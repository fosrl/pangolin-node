import {
    validateResourceSessionToken,
    createAccessTokenResourceSession,
    type SessionClientInfo
} from "@server/auth/sessions/resource";
import {
    type RedirectByHost,
    getRedirectsByHost,
    getResourceByDomain,
    getResourceRules,
    getRoleName,
    getRoleResourceAccess,
    getUserOrgRoleIds as getUserOrgRoles,
    getUserResourceAccess,
    getOrgLoginPage,
    getUserSessionWithUser,
    revalidateIdpSession,
    checkOrgAccessPolicy
} from "@server/routers/ws/verifySessionQueries";
import { matchesPath } from "@server/lib/traefik/rule";
import { rewriteRequestPath } from "@server/lib/traefik/middleware";
import config from "@server/lib/config";
import { isIpInCidr, stripPortFromHost } from "@server/lib/ip";
import {
    decideLoginRedirect,
    renderLoginLinkPage
} from "@server/lib/loginRedirects";
import { response } from "@server/lib/response";
import logger from "@server/logger";
import HttpCode from "@server/types/HttpCode";
import { NextFunction, Request, Response } from "express";
import createHttpError from "http-errors";
import { createLocalCache } from "@server/lib/createLocalCache";
import { z } from "zod";
import { fromError } from "zod-validation-error";
import { remoteGetCountryCodeForIp } from "@server/lib/geoip";
import { verifyPassword } from "@server/auth/password";
import {
    Org,
    Resource,
    ResourceAccessToken,
    AccessTokenUserData,
    ResourceHeaderAuth,
    ResourceHeaderAuthExtendedCompatibility,
    ResourcePassword,
    ResourcePincode,
    ResourceRule,
    ResourceSession
} from "@server/lib/types";
import {
    getResourceAccessToken,
    verifyResourceAccessToken
} from "@server/auth/verifyResourceAccessToken";
import { logRequestAudit } from "./logRequestAudit";
import { logAccessAudit } from "@server/lib/logAccessAudit";
import { remoteGetASNForIp } from "@server/lib/asn";
import { APP_VERSION } from "@server/lib/consts";
import { enforceResourceSessionLength } from "@server/lib/checkOrgAccessPolicy";
import { REGIONS } from "@server/db/regions";
import { isPathAllowed } from "@server/lib/pathMatch";
import { ipKeyGenerator, type Options } from "express-rate-limit";
import { createStore } from "@server/lib/rateLimitStore";

const APP_VERSION_PREPEND = `remote-${APP_VERSION}`;

const localCache = createLocalCache();

// Limit failed HTTP Basic (header auth) attempts per client IP and resource,
// matching the limits on /resource/:resourceId/password and /pincode.
const HEADER_AUTH_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const HEADER_AUTH_RATE_LIMIT_MAX = 15;
const headerAuthRateLimitStore = createStore();
headerAuthRateLimitStore.init?.({
    windowMs: HEADER_AUTH_RATE_LIMIT_WINDOW_MS,
    max: HEADER_AUTH_RATE_LIMIT_MAX
} as Options);

const verifyResourceSessionSchema = z.object({
    sessions: z.record(z.string(), z.string()).optional(),
    headers: z.record(z.string(), z.string()).optional(),
    query: z.record(z.string(), z.string()).optional(),
    originalRequestURL: z.url(),
    scheme: z.string(),
    host: z.string(),
    path: z.string(),
    method: z.string(),
    tls: z.boolean(),
    requestIp: z.string().optional(),
    badgerVersion: z.string().optional()
});

export type VerifyResourceSessionSchema = z.infer<
    typeof verifyResourceSessionSchema
>;

type BasicUserData = {
    dontStripSession?: boolean;
    userId: string;
    username: string;
    email: string | null;
    name: string | null;
    role: string | null;
};

// Some auth methods (e.g. email whitelist) only know the remote email and
// have no associated user record to attach userId/username/name/role to.
type EmailOnlyUserData = {
    dontStripSession?: boolean;
    email: string;
};

// Badger answers the client with this instead of its default 401
type ClientErrorResponse = {
    statusCode: number;
    contentType?: string;
    body: string;
};

export type VerifyUserResponse = {
    valid: boolean;
    headerAuthChallenged?: boolean;
    redirectUrl?: string;
    // Set alongside redirectUrl when the redirect is a configured Redirect
    // rather than a login bounce, so badger can answer 307 instead of 302.
    redirectPermanent?: boolean;
    userData?: BasicUserData;
    pangolinVersion?: string;
    dontStripSession?: boolean;
    clientError?: ClientErrorResponse;
};

export async function verifyResourceSession(
    req: Request,
    res: Response,
    next: NextFunction
): Promise<any> {
    logger.debug("Verify session: Badger sent", req.body); // remove when done testing

    const parsedBody = verifyResourceSessionSchema.safeParse(req.body);

    if (!parsedBody.success) {
        return next(
            createHttpError(
                HttpCode.BAD_REQUEST,
                fromError(parsedBody.error).toString()
            )
        );
    }

    try {
        const {
            sessions,
            host,
            originalRequestURL,
            requestIp,
            path,
            headers,
            query,
            method,
            badgerVersion
        } = parsedBody.data;

        // Extract HTTP Basic Auth credentials if present
        const clientHeaderAuth = extractBasicAuth(headers);

        const clientUserAgent = getClientHeader(headers, "user-agent");
        const clientIsBrowser = isBrowserUserAgent(clientUserAgent);

        const clientIp = requestIp
            ? stripPortFromHost(requestIp, badgerVersion)
            : undefined;

        logger.debug("Client IP:", { clientIp });

        const ipCC = clientIp
            ? await getCountryCodeFromIp(clientIp)
            : undefined;

        const ipAsn = clientIp ? await getAsnFromIp(clientIp) : undefined;

        let cleanHost = host;
        // if the host ends with :port, strip it
        if (cleanHost.match(/:[0-9]{1,5}$/)) {
            const matched = "" + cleanHost.match(/:[0-9]{1,5}$/);
            cleanHost = cleanHost.slice(0, -1 * matched.length);
        }

        // Redirects always win: they are routed ahead of resources in
        // Traefik and never require auth, even when attached to a resource,
        // so let a matching one through to the redirect middleware before
        // any resource lookup.
        const redirect = await findRedirect(cleanHost, path);
        if (redirect) {
            const redirectUrl = buildRedirectUrl(redirect, parsedBody.data);
            logger.debug(
                `Redirecting ${cleanHost}${path} to ${redirectUrl} (redirect ${redirect.redirectId})`
            );

            logRequestAudit(
                {
                    action: true,
                    reason: 110, // redirected
                    orgId: redirect.orgId,
                    location: ipCC
                },
                parsedBody.data
            );

            return redirected(res, redirectUrl, redirect.permanent);
        }

        const resourceCacheKey = `resource:${cleanHost}`;
        let resourceData:
            | {
                  resource: Resource | null;
                  pincode: ResourcePincode | null;
                  password: ResourcePassword | null;
                  headerAuth: ResourceHeaderAuth | null;
                  headerAuthExtendedCompatibility: ResourceHeaderAuthExtendedCompatibility | null;
                  applyRules: boolean | null;
                  sso: boolean | null;
                  emailWhitelistEnabled: boolean | null;
                  org: Org;
              }
            | undefined = localCache.get(resourceCacheKey);

        if (!resourceData) {
            const result = await getResourceByDomain(cleanHost);

            if (!result) {
                logger.debug(`Resource not found ${cleanHost}`);

                // TODO: we cant log this for now because we dont know the org
                // eventually it would be cool to show this for the server admin

                // logRequestAudit(
                //     {
                //         action: false,
                //         reason: 201, //resource not found
                //         location: ipCC
                //     },
                //     parsedBody.data
                // );

                return notAllowed(res);
            }

            resourceData = result;
            localCache.set(resourceCacheKey, resourceData, 5);
        }

        const {
            resource,
            applyRules,
            sso,
            pincode,
            password,
            headerAuth,
            emailWhitelistEnabled,
            headerAuthExtendedCompatibility
        } = resourceData;

        if (!resource) {
            logger.debug(`Resource not found ${cleanHost}`);

            // TODO: we cant log this for now because we dont know the org
            // eventually it would be cool to show this for the server admin

            // logRequestAudit(
            //     {
            //         action: false,
            //         reason: 201, //resource not found
            //         location: ipCC
            //     },
            //     parsedBody.data
            // );

            return notAllowed(res);
        }

        const { blockAccess, mode } = resource;
        const dontStripSession = ["ssh", "rdp", "vnc", "inference"].includes(
            mode ?? ""
        );

        if (blockAccess) {
            logger.debug("Resource blocked", host);

            logRequestAudit(
                {
                    action: false,
                    reason: 202, //resource blocked
                    resourceId: resource.resourceId,
                    orgId: resource.orgId,
                    location: ipCC
                },
                parsedBody.data
            );

            return notAllowed(res);
        }

        // check the rules
        if (applyRules) {
            const action = await checkRules(
                resource.resourceId,
                clientIp,
                path,
                ipCC,
                ipAsn,
                method
            );

            if (action === "ACCEPT") {
                logger.debug("Resource allowed by rule");

                logRequestAudit(
                    {
                        action: true,
                        reason: 100, // allowed by rule
                        resourceId: resource.resourceId,
                        orgId: resource.orgId,
                        location: ipCC
                    },
                    parsedBody.data
                );

                return allowed(res, undefined, dontStripSession);
            } else if (action === "DROP") {
                logger.debug("Resource denied by rule");

                // TODO: add rules type
                logRequestAudit(
                    {
                        action: false,
                        reason: 203, // dropped by rules
                        resourceId: resource.resourceId,
                        orgId: resource.orgId,
                        location: ipCC
                    },
                    parsedBody.data
                );

                return notAllowed(res);
            } else if (action === "PASS") {
                logger.debug(
                    "Resource passed by rule, continuing to auth checks"
                );
                // Continue to authentication checks below
            }

            // otherwise its undefined and we pass
        }

        // IMPORTANT: ADD NEW AUTH CHECKS HERE OR WHEN TURNING OFF ALL OTHER AUTH METHODS IT WILL JUST PASS
        if (
            !sso &&
            !pincode &&
            !password &&
            !emailWhitelistEnabled &&
            !headerAuth
        ) {
            logger.debug("Resource allowed because no auth");

            logRequestAudit(
                {
                    action: true,
                    reason: 101, // allowed no auth
                    resourceId: resource.resourceId,
                    orgId: resource.orgId,
                    location: ipCC
                },
                parsedBody.data
            );

            return allowed(res, undefined, dontStripSession);
        }

        // Only offer a browser redirect to clients that can actually follow one and log in
        // (an interactive browser). Non-browser clients (curl, scripts, bots, etc.) just get
        // an unauthorized response from Badger instead of a login redirect URL.
        const redirectPath = clientIsBrowser
            ? `/auth/resource/${encodeURIComponent(
                  resource.resourceGuid
              )}?redirect=${encodeURIComponent(originalRequestURL)}`
            : undefined;

        // check for access token in headers
        if (
            headers &&
            headers[
                config.getRemoteConfig().resource_access_token_headers.id
            ] &&
            headers[
                config.getRemoteConfig().resource_access_token_headers.token
            ]
        ) {
            const accessTokenId =
                headers[
                    config.getRemoteConfig().resource_access_token_headers.id
                ];
            const accessToken =
                headers[
                    config.getRemoteConfig().resource_access_token_headers.token
                ];

            const {
                valid,
                error,
                tokenItem,
                userData
            } = await verifyResourceAccessToken({
                accessToken,
                accessTokenId,
                resourceId: resource.resourceId
            });

            if (error) {
                logger.debug("Access token invalid: " + error);
            }

            if (!valid) {
                if (config.getRawConfig().app.log_failed_attempts) {
                    logger.info(
                        `Resource access token is invalid. Resource ID: ${
                            resource.resourceId
                        }. IP: ${clientIp}.`
                    );
                }
            }

            if (valid && tokenItem) {
                return await allowAccessToken(
                    res,
                    resource,
                    tokenItem,
                    sessions,
                    dontStripSession,
                    parsedBody.data,
                    ipCC,
                    userData
                );
            }
        }

        if (
            query &&
            query[config.getRemoteConfig().resource_access_token_param]
        ) {
            const token =
                query[config.getRemoteConfig().resource_access_token_param];

            const [accessTokenId, accessToken] = token.split(".");

            const {
                valid,
                error,
                tokenItem,
                userData
            } = await verifyResourceAccessToken({
                accessToken,
                accessTokenId,
                resourceId: resource.resourceId
            });

            if (error) {
                logger.debug("Access token invalid: " + error);
            }

            if (!valid) {
                if (config.getRawConfig().app.log_failed_attempts) {
                    logger.info(
                        `Resource access token is invalid. Resource ID: ${
                            resource.resourceId
                        }. IP: ${clientIp}.`
                    );
                }
            }

            if (valid && tokenItem) {
                return await allowAccessToken(
                    res,
                    resource,
                    tokenItem,
                    sessions,
                    dontStripSession,
                    parsedBody.data,
                    ipCC,
                    userData
                );
            }
        }

        // check for HTTP Basic Auth header
        const clientHeaderAuthKey = `headerAuth:${resource.resourceId}:${clientHeaderAuth}`;
        if (headerAuth && clientHeaderAuth) {
            if (localCache.get(clientHeaderAuthKey)) {
                logger.debug(
                    "Resource allowed because header auth is valid (cached)"
                );

                logRequestAudit(
                    {
                        action: true,
                        reason: 103, // valid header auth
                        resourceId: resource.resourceId,
                        orgId: resource.orgId,
                        location: ipCC
                    },
                    parsedBody.data
                );

                return allowed(res, undefined, dontStripSession);
            }

            // Count the attempt before hashing so concurrent guesses can't
            // slip past the limit; successful attempts are refunded below.
            const rateLimitKey = `headerAuth:${ipKeyGenerator(clientIp || "unknown")}:${resource.resourceId}`;
            const { totalHits } =
                await headerAuthRateLimitStore.increment(rateLimitKey);
            const rateLimited = totalHits > HEADER_AUTH_RATE_LIMIT_MAX;

            if (rateLimited) {
                if (config.getRawConfig().app.log_failed_attempts) {
                    logger.info(
                        `Header auth rate limit exceeded. Resource ID: ${
                            resource.resourceId
                        }. IP: ${clientIp}.`
                    );
                }
            } else if (
                await verifyPassword(
                    clientHeaderAuth,
                    headerAuth.headerAuthHash
                )
            ) {
                await headerAuthRateLimitStore.decrement(rateLimitKey);
                localCache.set(clientHeaderAuthKey, clientHeaderAuth, 5);
                logger.debug("Resource allowed because header auth is valid");

                logRequestAudit(
                    {
                        action: true,
                        reason: 103, // valid header auth
                        resourceId: resource.resourceId,
                        orgId: resource.orgId,
                        location: ipCC
                    },
                    parsedBody.data
                );

                return allowed(res, undefined, dontStripSession);
            }

            if (
                // we dont want to redirect if this is the only auth method and we did not pass here
                !sso &&
                !pincode &&
                !password &&
                !emailWhitelistEnabled &&
                !headerAuthExtendedCompatibility?.extendedCompatibilityIsActivated
            ) {
                logRequestAudit(
                    {
                        action: false,
                        reason: 299, // no more auth methods
                        resourceId: resource.resourceId,
                        orgId: resource.orgId,
                        location: ipCC
                    },
                    parsedBody.data
                );

                return notAllowed(res);
            }
        } else if (headerAuth) {
            // if there are no other auth methods we need to return unauthorized if nothing is provided
            if (
                !sso &&
                !pincode &&
                !password &&
                !emailWhitelistEnabled &&
                !headerAuthExtendedCompatibility?.extendedCompatibilityIsActivated
            ) {
                logRequestAudit(
                    {
                        action: false,
                        reason: 299, // no more auth methods
                        resourceId: resource.resourceId,
                        orgId: resource.orgId,
                        location: ipCC
                    },
                    parsedBody.data
                );

                return notAllowed(res);
            }
        }

        if (!sessions) {
            if (config.getRawConfig().app.log_failed_attempts) {
                logger.info(
                    `Missing resource sessions. Resource ID: ${
                        resource.resourceId
                    }. IP: ${clientIp}.`
                );
            }

            logRequestAudit(
                {
                    action: false,
                    reason: 204, // no sessions
                    resourceId: resource.resourceId,
                    orgId: resource.orgId,
                    location: ipCC
                },
                parsedBody.data
            );

            return notAllowed(res);
        }

        const resourceSessionToken = extractResourceSessionToken(
            sessions,
            resource.ssl
        );

        if (resourceSessionToken) {
            const sessionCacheKey = `session:${resource.resourceId}:${resourceSessionToken}`;
            let resourceSession: ResourceSession | null | undefined =
                localCache.get(sessionCacheKey);

            if (!resourceSession) {
                const result = await validateResourceSessionToken(
                    resourceSessionToken,
                    resource.resourceId
                );

                resourceSession = result?.resourceSession;
                if (resourceSession) {
                    localCache.set(sessionCacheKey, resourceSession, 5);
                    // Outlives the session entry so a cached session always
                    // finds its email
                    localCache.set(
                        `whitelistEmail:${resourceSession.whitelistId}:${resourceSession.policyWhitelistId}`,
                        result.whitelistEmail ?? null,
                        12
                    );
                }
            }

            // sessions are scoped to a single resource; never honor one issued for another
            if (
                resourceSession &&
                resourceSession.resourceId !== resource.resourceId
            ) {
                resourceSession = null;
            }

            if (resourceSession?.isRequestToken) {
                logger.debug(
                    "Resource not allowed because session is a temporary request token"
                );
                if (config.getRawConfig().app.log_failed_attempts) {
                    logger.info(
                        `Resource session is an exchange token. Resource ID: ${
                            resource.resourceId
                        }. IP: ${clientIp}.`
                    );
                }

                logRequestAudit(
                    {
                        action: false,
                        reason: 205, // temporary request token
                        resourceId: resource.resourceId,
                        orgId: resource.orgId,
                        location: ipCC
                    },
                    parsedBody.data
                );

                return notAllowed(res);
            }

            if (resourceSession) {
                // only run this check if not SSO session; SSO session length is checked later
                const accessPolicy = enforceResourceSessionLength(
                    resourceSession,
                    resourceData.org
                );

                if (!accessPolicy.valid) {
                    logger.debug(
                        "Resource session invalid due to org policy:",
                        accessPolicy.error
                    );
                    return loginRequired(
                        res,
                        redirectPath,
                        resource,
                        parsedBody.data,
                        clientIp
                    );
                }

                if (
                    pincode &&
                    (resourceSession.pincodeId ||
                        resourceSession.policyPincodeId)
                ) {
                    logger.debug(
                        "Resource allowed because pincode session is valid"
                    );

                    logRequestAudit(
                        {
                            action: true,
                            reason: 104, // valid pincode
                            resourceId: resource.resourceId,
                            orgId: resource.orgId,
                            location: ipCC,
                            metadata: {
                                resourceSessionId: resourceSession.sessionId
                            }
                        },
                        parsedBody.data
                    );

                    return allowed(res, undefined, dontStripSession);
                }

                if (
                    password &&
                    (resourceSession.passwordId ||
                        resourceSession.policyPasswordId)
                ) {
                    logger.debug(
                        "Resource allowed because password session is valid"
                    );

                    logRequestAudit(
                        {
                            action: true,
                            reason: 105, // valid password
                            resourceId: resource.resourceId,
                            orgId: resource.orgId,
                            location: ipCC,
                            metadata: {
                                resourceSessionId: resourceSession.sessionId
                            }
                        },
                        parsedBody.data
                    );

                    return allowed(res, undefined, dontStripSession);
                }

                if (
                    emailWhitelistEnabled &&
                    (resourceSession.whitelistId ||
                        resourceSession.policyWhitelistId)
                ) {
                    logger.debug(
                        "Resource allowed because whitelist session is valid"
                    );

                    const whitelistEmail: string | null | undefined =
                        localCache.get(
                            `whitelistEmail:${resourceSession.whitelistId}:${resourceSession.policyWhitelistId}`
                        );

                    logRequestAudit(
                        {
                            action: true,
                            reason: 106, // valid email
                            resourceId: resource.resourceId,
                            orgId: resource.orgId,
                            location: ipCC,
                            metadata: {
                                resourceSessionId: resourceSession.sessionId
                            }
                        },
                        parsedBody.data
                    );

                    return allowed(
                        res,
                        forwardedUserData(
                            resource,
                            whitelistEmail ? { email: whitelistEmail } : undefined
                        ),
                        dontStripSession
                    );
                }

                if (resourceSession.accessTokenId) {
                    const tokenData = await getResourceAccessToken(
                        resourceSession.accessTokenId
                    );
                    const tokenItem = tokenData?.tokenItem;
                    const userData = tokenData?.userData;

                    if (
                        tokenItem &&
                        tokenItem.resourceId === resource.resourceId
                    ) {
                        logger.debug(
                            "Resource allowed because access token session is valid"
                        );

                        logAccessTokenRequestAudit(
                            {
                                resourceId: resource.resourceId,
                                orgId: resource.orgId,
                                location: ipCC,
                                accessTokenId: resourceSession.accessTokenId,
                                tokenTitle: tokenItem.title ?? null,
                                userData,
                                resourceSessionId: resourceSession.sessionId
                            },
                            parsedBody.data
                        );

                        return allowed(
                            res,
                            forwardedUserData(resource, userData),
                            dontStripSession
                        );
                    }

                    logger.debug(
                        "Access token session does not belong to this resource"
                    );
                }

                if (resourceSession.userSessionId && sso) {
                    const userAccessCacheKey = `userAccess:${
                        resourceSession.userSessionId
                    }:${resource.resourceId}`;

                    let allowedUserData: BasicUserData | null | undefined =
                        localCache.get(userAccessCacheKey);

                    if (allowedUserData === undefined) {
                        allowedUserData = await isUserAllowedToAccessResource(
                            resourceSession.userSessionId,
                            resource,
                            resourceData.org
                        );

                        // this is query intensive so let it cache a little longer
                        localCache.set(userAccessCacheKey, allowedUserData, 12);
                    }

                    if (
                        allowedUserData !== null &&
                        allowedUserData !== undefined
                    ) {
                        logger.debug(
                            "Resource allowed because user session is valid"
                        );

                        logRequestAudit(
                            {
                                action: true,
                                reason: 107, // valid sso
                                resourceId: resource.resourceId,
                                orgId: resource.orgId,
                                location: ipCC,
                                user: {
                                    username: allowedUserData.username,
                                    userId: allowedUserData.userId
                                },
                                metadata: {
                                    resourceSessionId: resourceSession.sessionId
                                }
                            },
                            parsedBody.data
                        );

                        return allowed(
                            res,
                            forwardedUserData(resource, {
                                ...allowedUserData,
                                dontStripSession
                            }),
                            dontStripSession
                        );
                    }
                }
            }
        }

        // If headerAuthExtendedCompatibility is activated but no clientHeaderAuth provided, force client to challenge.
        // Skip the challenge when SSO is also enabled so browsers get the SSO redirect instead of a native Basic
        // Auth dialog; clients that proactively send Authorization: Basic are still accepted above.
        if (
            headerAuthExtendedCompatibility &&
            headerAuthExtendedCompatibility.extendedCompatibilityIsActivated &&
            !clientHeaderAuth &&
            !sso
        ) {
            return headerAuthChallenged(res, redirectPath, resource.orgId);
        }

        logger.debug("No more auth to check, resource not allowed");

        if (config.getRawConfig().app.log_failed_attempts) {
            logger.info(
                `Resource access not allowed. Resource ID: ${
                    resource.resourceId
                }. IP: ${clientIp}.`
            );
        }

        logger.debug(`Redirecting to login at ${redirectPath}`);

        logRequestAudit(
            {
                action: false,
                reason: 299, // no more auth methods
                resourceId: resource.resourceId,
                orgId: resource.orgId,
                location: ipCC
            },
            parsedBody.data
        );

        return loginRequired(
            res,
            redirectPath,
            resource,
            parsedBody.data,
            clientIp
        );
    } catch (e) {
        console.error(e);
        return next(
            createHttpError(
                HttpCode.INTERNAL_SERVER_ERROR,
                "Failed to verify session"
            )
        );
    }
}

function extractResourceSessionToken(
    sessions: Record<string, string>,
    ssl: boolean
) {
    const prefix = `${config.getRemoteConfig().session_cookie_name}${
        ssl ? "_s" : ""
    }`;

    const all: { cookieName: string; token: string; priority: number }[] = [];

    for (const [key, value] of Object.entries(sessions)) {
        const parts = key.split(".");
        const timestamp = parts[parts.length - 1];

        // check if string is only numbers
        if (!/^\d+$/.test(timestamp)) {
            continue;
        }

        // cookie name is the key without the timestamp
        const cookieName = key.slice(0, -timestamp.length - 1);

        if (cookieName === prefix) {
            all.push({
                cookieName,
                token: value,
                priority: parseInt(timestamp)
            });
        }
    }

    // sort by priority in desc order
    all.sort((a, b) => b.priority - a.priority);

    const latest = all[0];

    if (!latest) {
        return;
    }

    return latest.token;
}

async function findRedirect(
    host: string,
    path: string
): Promise<RedirectByHost | null> {
    const cacheKey = `redirects:${host}`;
    let candidates: RedirectByHost[] | undefined = localCache.get(cacheKey);
    if (!candidates) {
        candidates = await getRedirectsByHost(host);
        localCache.set(cacheKey, candidates, 5);
    }

    // Candidates come back highest priority first, matching the order
    // Traefik evaluates the routers in.
    return (
        candidates.find((r) =>
            matchesPath(path, r.matchPath, r.pathMatchType)
        ) ?? null
    );
}

/**
 * Destination for a configured redirect: the scheme and host come from the
 * redirect's destination, the request's query is kept and the path is run
 * through the redirect's rewrite rules (if any).
 */
function buildRedirectUrl(
    redirect: RedirectByHost,
    request: VerifyResourceSessionSchema
): string {
    const newPath = rewriteRequestPath(
        request.path,
        redirect.matchPath,
        redirect.pathMatchType,
        redirect.rewritePath,
        redirect.rewritePathType
    );

    let search = "";
    try {
        search = new URL(request.originalRequestURL).search;
    } catch {
        // originalRequestURL is validated as a URL, so this is only defensive
    }

    return `${redirect.destinationHost}${newPath}${search}`;
}

// Like a notAllowed login bounce, but the destination is the configured
// redirect target rather than the auth page.
function redirected(res: Response, redirectUrl: string, permanent: boolean) {
    const data = {
        data: {
            valid: true,
            redirectUrl,
            redirectPermanent: permanent,
            pangolinVersion: APP_VERSION_PREPEND
        },
        success: true,
        error: false,
        message: "Redirected",
        status: HttpCode.OK
    };
    return response<VerifyUserResponse>(res, data);
}

export type LoginPage = {
    loginPageId: number;
    subdomain: string | null;
    fullDomain: string | null;
    exitNodeId: number | null;
    domainId: string | null;
};

// Denies a request that needs a login. Browsers are redirected to the login
// page, unless the request can't use it or the client was sent there too often.
async function loginRequired(
    res: Response,
    redirectPath: string | undefined,
    resource: Resource,
    request: VerifyResourceSessionSchema,
    clientIp: string | undefined
) {
    if (!redirectPath) {
        return notAllowed(res);
    }

    const decision = decideLoginRedirect(
        request,
        clientIp,
        resource.resourceId
    );
    if (decision === "deny") {
        return notAllowed(res);
    }
    if (decision === "link") {
        const endpoint = await getLoginEndpoint(resource.orgId);
        return notAllowedWithClientError(res, {
            statusCode: HttpCode.UNAUTHORIZED,
            contentType: "text/html; charset=utf-8",
            body: renderLoginLinkPage(`${endpoint}${redirectPath}`)
        });
    }
    return notAllowed(res, redirectPath, resource.orgId);
}

async function getLoginEndpoint(orgId?: string): Promise<string> {
    const loginPage: LoginPage | null = await getOrgLoginPage(orgId);
    const managed = config.getRawConfig().managed;

    if (loginPage && loginPage.domainId && loginPage.fullDomain) {
        const method = managed?.endpoint.startsWith("https") ? "https" : "http";
        return `${method}://${loginPage.fullDomain}`;
    }
    return managed?.redirect_endpoint || managed?.endpoint || "";
}

function notAllowedWithClientError(
    res: Response,
    clientError: ClientErrorResponse
) {
    return response<VerifyUserResponse>(res, {
        data: {
            valid: false,
            clientError,
            pangolinVersion: APP_VERSION_PREPEND
        },
        success: true,
        error: false,
        message: "Access denied",
        status: HttpCode.OK
    });
}

async function notAllowed(
    res: Response,
    redirectPath?: string,
    orgId?: string
) {
    const redirectUrl = redirectPath
        ? `${await getLoginEndpoint(orgId)}${redirectPath}`
        : undefined;

    const data = {
        data: {
            valid: false,
            redirectUrl,
            pangolinVersion: APP_VERSION_PREPEND
        },
        success: true,
        error: false,
        message: "Access denied",
        status: HttpCode.OK
    };
    logger.debug(JSON.stringify(data));
    return response<VerifyUserResponse>(res, data);
}

// Badger only sets the Remote-* identity headers for fields present in the
// response, so omitting the user data is enough to keep them off the upstream
// request. Some backends (e.g. embedded device web servers) reject requests
// carrying headers they don't recognize.
function forwardedUserData<T>(
    resource: Resource,
    userData: T | undefined
): T | undefined {
    // Treat a missing value (older managed versions) as enabled
    return resource.forwardIdentityHeaders === false ? undefined : userData;
}

function allowed(
    res: Response,
    userData?: BasicUserData | EmailOnlyUserData,
    dontStripSession?: boolean
) {
    const baseData =
        userData !== undefined && userData !== null
            ? {
                  valid: true,
                  ...userData,
                  pangolinVersion: APP_VERSION_PREPEND
              }
            : { valid: true, pangolinVersion: APP_VERSION_PREPEND };
    const data = {
        data: dontStripSession
            ? { ...baseData, dontStripSession: true }
            : baseData,
        success: true,
        error: false,
        message: "Access allowed",
        status: HttpCode.OK
    };
    return response<VerifyUserResponse>(res, data);
}

async function allowAccessToken(
    res: Response,
    resource: Resource,
    tokenItem: ResourceAccessToken,
    sessions: Record<string, string> | undefined,
    dontStripSession: boolean | undefined,
    auditBody: VerifyResourceSessionSchema,
    location?: string,
    userData?: AccessTokenUserData
) {
    const auditData = {
        resourceId: resource.resourceId,
        orgId: resource.orgId,
        location,
        accessTokenId: tokenItem.accessTokenId,
        tokenTitle: tokenItem.title,
        userData
    };

    if (!tokenItem.persistSession) {
        logAccessTokenRequestAudit(auditData, auditBody);
        logAccessTokenAccessAudit(tokenItem, resource, userData, auditBody);
        return allowed(
            res,
            forwardedUserData(resource, userData),
            dontStripSession
        );
    }

    const resourceSessionToken = extractResourceSessionToken(
        sessions ?? {},
        resource.ssl
    );

    if (resourceSessionToken) {
        const sessionCacheKey = `session:${resource.resourceId}:${resourceSessionToken}`;
        let resourceSession: ResourceSession | null | undefined =
            localCache.get(sessionCacheKey);

        if (!resourceSession) {
            const result = await validateResourceSessionToken(
                resourceSessionToken,
                resource.resourceId
            );
            resourceSession = result?.resourceSession;
            if (resourceSession) {
                localCache.set(sessionCacheKey, resourceSession, 5);
            }
        }

        if (
            resourceSession &&
            resourceSession.resourceId === resource.resourceId &&
            !resourceSession.isRequestToken &&
            resourceSession.accessTokenId === tokenItem.accessTokenId
        ) {
            logger.debug(
                "Resource allowed because existing access token session is valid"
            );
            logAccessTokenRequestAudit(
                { ...auditData, resourceSessionId: resourceSession.sessionId },
                auditBody
            );
            return allowed(
                res,
                forwardedUserData(resource, userData),
                dontStripSession
            );
        }
    }

    const sessionId = await createAccessTokenSession(res, resource, tokenItem, {
        ip: auditBody.requestIp
            ? stripPortFromHost(auditBody.requestIp, auditBody.badgerVersion)
            : null,
        userAgent: getClientHeader(auditBody.headers, "user-agent"),
        countryCode: location
    });
    logAccessTokenRequestAudit(
        { ...auditData, resourceSessionId: sessionId },
        auditBody
    );
    logAccessTokenAccessAudit(
        tokenItem,
        resource,
        userData,
        auditBody,
        sessionId
    );
    return allowed(res, forwardedUserData(resource, userData));
}

// Sets the session cookie on the response and returns the new session's id;
// the caller sends the response.
async function createAccessTokenSession(
    res: Response,
    resource: Resource,
    tokenItem: ResourceAccessToken,
    clientInfo: SessionClientInfo
): Promise<string | undefined> {
    const sess = await createAccessTokenResourceSession(
        resource.resourceId,
        tokenItem.accessTokenId,
        clientInfo
    );

    if (!sess) {
        logger.error(
            "Failed to create access token session via hybrid endpoint"
        );
        return undefined;
    }

    res.appendHeader("Set-Cookie", sess.cookie);
    logger.debug("Access token is valid, creating new session");
    return sess.sessionId ?? undefined;
}

function logAccessTokenRequestAudit(
    data: {
        resourceId: number;
        orgId: string;
        location?: string;
        accessTokenId: string;
        tokenTitle: string | null;
        userData?: BasicUserData;
        resourceSessionId?: string;
    },
    body: VerifyResourceSessionSchema
) {
    if (data.userData) {
        logRequestAudit(
            {
                action: true,
                reason: 102, // valid access token
                resourceId: data.resourceId,
                orgId: data.orgId,
                location: data.location,
                user: {
                    username: data.userData.username,
                    userId: data.userData.userId
                },
                metadata: {
                    accessTokenId: data.accessTokenId,
                    accessTokenTitle: data.tokenTitle,
                    resourceSessionId: data.resourceSessionId
                }
            },
            body
        );
        return;
    }

    logRequestAudit(
        {
            action: true,
            reason: 102, // valid access token
            resourceId: data.resourceId,
            orgId: data.orgId,
            location: data.location,
            apiKey: {
                name: data.tokenTitle,
                apiKeyId: data.accessTokenId
            },
            metadata: data.resourceSessionId
                ? { resourceSessionId: data.resourceSessionId }
                : undefined
        },
        body
    );
}

function logAccessTokenAccessAudit(
    tokenItem: ResourceAccessToken,
    resource: Resource,
    userData: BasicUserData | undefined,
    body: VerifyResourceSessionSchema,
    resourceSessionId?: string
) {
    const userAgent =
        body.headers?.["user-agent"] || body.headers?.["User-Agent"];

    if (userData) {
        logAccessAudit({
            orgId: resource.orgId,
            resourceId: resource.resourceId,
            action: true,
            type: "accessToken",
            user: {
                username: userData.username,
                userId: userData.userId
            },
            metadata: {
                accessTokenId: tokenItem.accessTokenId,
                accessTokenTitle: tokenItem.title,
                resourceSessionId
            },
            userAgent,
            requestIp: body.requestIp
        });
        return;
    }

    logAccessAudit({
        orgId: resource.orgId,
        resourceId: resource.resourceId,
        action: true,
        type: "accessToken",
        apiKey: {
            name: tokenItem.title,
            apiKeyId: tokenItem.accessTokenId
        },
        metadata: resourceSessionId ? { resourceSessionId } : undefined,
        userAgent,
        requestIp: body.requestIp
    });
}

async function headerAuthChallenged(
    res: Response,
    redirectPath?: string,
    orgId?: string
) {
    const redirectUrl = redirectPath
        ? `${await getLoginEndpoint(orgId)}${redirectPath}`
        : undefined;

    const data = {
        data: {
            headerAuthChallenged: true,
            valid: false,
            redirectUrl,
            pangolinVersion: APP_VERSION_PREPEND
        },
        success: true,
        error: false,
        message: "Access denied",
        status: HttpCode.OK
    };
    logger.debug(JSON.stringify(data));
    return response<VerifyUserResponse>(res, data);
}

async function isUserAllowedToAccessResource(
    userSessionId: string,
    resource: Resource,
    org: Org
): Promise<BasicUserData | null> {
    if (!(await revalidateIdpSession(userSessionId))) {
        return null;
    }

    const result = await getUserSessionWithUser(userSessionId);

    if (!result) {
        logger.debug(`User session not found`, {
            userSessionId
        });
        return null;
    }

    const { user, session } = result;

    if (!user || !session) {
        return null;
    }

    if (
        config.getRemoteConfig().require_email_verification &&
        !user.emailVerified
    ) {
        return null;
    }

    const userOrgRoles = await getUserOrgRoles(user.userId, resource.orgId);

    if (!userOrgRoles.length) {
        logger.debug(`User does not have any roles in the org`, {
            userId: user.userId,
            orgId: resource.orgId
        });
        return null;
    }

    const accessPolicy = await checkOrgAccessPolicy({
        orgId: org.orgId,
        userId: user.userId,
        sessionId: session.sessionId
    });
    if (!accessPolicy.allowed || accessPolicy.error) {
        logger.debug(`User not allowed by org access policy because`, {
            accessPolicy
        });
        return null;
    }

    const roleResourceAccess = await getRoleResourceAccess(
        resource.resourceId,
        userOrgRoles.map((r) => r.roleId)
    );
    if (roleResourceAccess && roleResourceAccess.length > 0) {
        return {
            userId: user.userId,
            username: user.username,
            email: user.email,
            name: user.name,
            role: userOrgRoles.map((r) => r.roleName).join(", ")
        };
    } else {
        logger.debug(`User's roles do not have access to the resource`, {
            userId: user.userId,
            resourceId: resource.resourceId,
            roleIds: userOrgRoles.map((r) => r.roleId)
        });
    }

    const userResourceAccess = await getUserResourceAccess(
        user.userId,
        resource.resourceId
    );

    if (userResourceAccess) {
        return {
            userId: user.userId,
            username: user.username,
            email: user.email,
            name: user.name,
            role: userOrgRoles.map((r) => r.roleName).join(", ")
        };
    } else {
        logger.debug(`User does not have direct access to the resource`, {
            userId: user.userId,
            resourceId: resource.resourceId
        });
    }

    return null;
}

async function checkRules(
    resourceId: number,
    clientIp: string | undefined,
    path: string | undefined,
    ipCC?: string,
    ipAsn?: number,
    method?: string
): Promise<"ACCEPT" | "DROP" | "PASS" | undefined> {
    const ruleCacheKey = `rules:${resourceId}`;

    let rules: ResourceRule[] | undefined = localCache.get(ruleCacheKey);

    if (!rules) {
        rules = await getResourceRules(resourceId);
        localCache.set(ruleCacheKey, rules, 5);
    }

    if (rules.length === 0) {
        logger.debug("No rules found for resource", resourceId);
        return;
    }

    // sort rules by priority in ascending order
    rules = rules.sort((a, b) => a.priority - b.priority);

    for (const rule of rules) {
        if (!rule.enabled) {
            continue;
        }

        if (
            clientIp &&
            rule.match === "CIDR" &&
            isIpInCidr(clientIp, rule.value)
        ) {
            return rule.action as any;
        } else if (clientIp && rule.match === "IP" && clientIp === rule.value) {
            return rule.action as any;
        } else if (
            path &&
            rule.match === "PATH" &&
            isPathAllowed(
                rule.value,
                path,
                rule.action === "ACCEPT" ? "all" : "any"
            )
        ) {
            return rule.action as any;
        } else if (clientIp && (rule.match === "COUNTRY" || rule.match === "COUNTRY_IS_NOT")) {
            // COUNTRY=ALL should not affect local/private/CGNAT addresses.
            if (
                rule.value.toUpperCase() === "ALL" &&
                isLocalOrCarrierGradeNatIp(clientIp)
            ) {
                continue;
            }

            const inCountry = await isIpInGeoIP(ipCC, rule.value);
            const matched = rule.match === "COUNTRY" ? inCountry : !inCountry;

            if (matched) {
                return rule.action as any;
            }
        } else if (clientIp && rule.match === "ASN") {
            // ASN=ALL/AS0 should not affect local/private/CGNAT addresses.
            if (
                (rule.value.toUpperCase() === "ALL" ||
                    rule.value.toUpperCase() === "AS0") &&
                isLocalOrCarrierGradeNatIp(clientIp)
            ) {
                continue;
            }

            if (await isIpInAsn(ipAsn, rule.value)) {
                return rule.action as any;
            }
        } else if (
            clientIp &&
            rule.match === "REGION" &&
            (await isIpInRegion(ipCC, rule.value))
        ) {
            return rule.action as any;
        } else if (
            method &&
            rule.match === "METHOD" &&
            isMethodAllowed(rule.value, method)
        ) {
            return rule.action as any;
        }
    }

    return;
}

// rule.value holds a comma-separated list of HTTP methods, e.g. "POST,PUT".
function isMethodAllowed(ruleValue: string, method: string): boolean {
    const requestMethod = method.toUpperCase();
    return ruleValue
        .split(",")
        .some((ruleMethod) => ruleMethod.trim().toUpperCase() === requestMethod);
}

export { isPathAllowed };

async function isIpInGeoIP(
    ipCountryCode: string | undefined,
    checkCountryCode: string
): Promise<boolean> {
    if (checkCountryCode === "ALL") {
        return true;
    }

    return ipCountryCode?.toUpperCase() === checkCountryCode.toUpperCase();
}

function isLocalOrCarrierGradeNatIp(ip: string): boolean {
    const localAndCgnatCidrs = [
        "10.0.0.0/8",
        "172.16.0.0/12",
        "192.168.0.0/16",
        "100.64.0.0/10",
        "127.0.0.0/8",
        "169.254.0.0/16",
        "::1/128",
        "fc00::/7",
        "fe80::/10"
    ];

    try {
        return localAndCgnatCidrs.some((cidr) => isIpInCidr(ip, cidr));
    } catch {
        return false;
    }
}

async function isIpInAsn(
    ipAsn: number | undefined,
    checkAsn: string
): Promise<boolean> {
    // Handle "ALL" special case
    if (checkAsn === "ALL" || checkAsn === "AS0") {
        return true;
    }

    if (!ipAsn) {
        return false;
    }

    // Normalize the check ASN - remove "AS" prefix if present and convert to number
    const normalizedCheckAsn = checkAsn.toUpperCase().replace(/^AS/, "");
    const checkAsnNumber = parseInt(normalizedCheckAsn, 10);

    if (isNaN(checkAsnNumber)) {
        logger.warn(`Invalid ASN format in rule: ${checkAsn}`);
        return false;
    }

    const match = ipAsn === checkAsnNumber;
    logger.debug(
        `ASN check: IP ASN ${ipAsn} ${match ? "matches" : "does not match"} rule ASN ${checkAsnNumber}`
    );

    return match;
}

export async function isIpInRegion(
    ipCountryCode: string | undefined,
    checkRegionCode: string
): Promise<boolean> {
    if (!ipCountryCode) {
        return false;
    }

    const upperCode = ipCountryCode.toUpperCase();

    for (const region of REGIONS) {
        // Check if it's a top-level region (continent)
        if (region.id === checkRegionCode) {
            for (const subregion of region.includes) {
                if (subregion.countries.includes(upperCode)) {
                    logger.debug(
                        `Country ${upperCode} is in region ${region.id} (${region.name})`
                    );
                    return true;
                }
            }
            logger.debug(
                `Country ${upperCode} is not in region ${region.id} (${region.name})`
            );
            return false;
        }

        // Check subregions
        for (const subregion of region.includes) {
            if (subregion.id === checkRegionCode) {
                if (subregion.countries.includes(upperCode)) {
                    logger.debug(
                        `Country ${upperCode} is in region ${subregion.id} (${subregion.name})`
                    );
                    return true;
                }
                logger.debug(
                    `Country ${upperCode} is not in region ${subregion.id} (${subregion.name})`
                );
                return false;
            }
        }
    }

    return false;
}

async function getAsnFromIp(ip: string): Promise<number | undefined> {
    const asnCacheKey = `asn:${ip}`;

    let cachedAsn: number | undefined = localCache.get(asnCacheKey);

    if (!cachedAsn) {
        cachedAsn = await remoteGetASNForIp(ip); // do it locally
        // Cache for longer since IP ASN doesn't change frequently
        if (cachedAsn) {
            localCache.set(asnCacheKey, cachedAsn, 300); // 5 minutes
        }
    }

    return cachedAsn;
}

async function getCountryCodeFromIp(ip: string): Promise<string | undefined> {
    const geoIpCacheKey = `geoip:${ip}`;

    let cachedCountryCode: string | undefined = localCache.get(geoIpCacheKey);

    if (!cachedCountryCode) {
        cachedCountryCode = await remoteGetCountryCodeForIp(ip); // do it locally
        // Only cache successful lookups to avoid filling cache with undefined values
        if (cachedCountryCode) {
            // Cache for longer since IP geolocation doesn't change frequently
            localCache.set(geoIpCacheKey, cachedCountryCode, 300); // 5 minutes
        }
    }

    return cachedCountryCode;
}

// Permissive by default: only reject known non-browser clients or a missing
// User-Agent (real browsers always send one). This avoids blocking real
// browsers whose UA string doesn't match a hardcoded allow-list.
const NON_BROWSER_USER_AGENT_PATTERNS = [
    /curl/,
    /wget/,
    /python-requests/,
    /python-urllib/,
    /python-httpx/,
    /httpx/,
    /httpcore/,
    /aiohttp/,
    /urllib3/,
    /openai\//,
    /anthropic/,
    /go-http-client/,
    /okhttp/,
    /axios/,
    /node-fetch/,
    /undici/,
    /postmanruntime/,
    /insomnia/,
    /libwww-perl/,
    /java\//,
    /\bjava\b/,
    /jakarta/,
    /jersey/,
    /netty/,
    /jetty/,
    /eclipse/,
    /dbeaver/,
    /ruby/,
    /php/,
    /bot/,
    /spider/,
    /crawler/,
    /headlesschrome/,
    /phantomjs/,
    /httpclient/,
    /prometheus/,
    /go-resty/,
    /apache-httpclient/,
    /scrapy/
];

function isBrowserUserAgent(userAgent: string | undefined): boolean {
    if (!userAgent) {
        return false;
    }

    const ua = userAgent.toLowerCase();

    return !NON_BROWSER_USER_AGENT_PATTERNS.some((pattern) => pattern.test(ua));
}

function getClientHeader(
    headers: Record<string, string> | undefined,
    name: string
): string | undefined {
    if (!headers) {
        return undefined;
    }
    const lower = name.toLowerCase();
    for (const [key, value] of Object.entries(headers)) {
        if (key.toLowerCase() === lower) {
            return value;
        }
    }
    return undefined;
}

function extractBasicAuth(
    headers: Record<string, string> | undefined
): string | undefined {
    if (!headers || (!headers.authorization && !headers.Authorization)) {
        return;
    }

    const authHeader = headers.authorization || headers.Authorization;

    // Check if it's Basic Auth
    if (!authHeader.startsWith("Basic ")) {
        logger.debug("Authorization header is not Basic Auth");
        return;
    }

    try {
        // Extract the base64 encoded credentials
        return authHeader.slice("Basic ".length);
    } catch (error) {
        logger.debug("Basic Auth: Failed to decode credentials", {
            error: error instanceof Error ? error.message : "Unknown error"
        });
    }
}
