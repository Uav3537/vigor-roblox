import { RobloxBatcher, captureHeaders, mapRoute, nullOn, type RobloxBatchRoute } from "@/core/batcher"
import type { RobloxCacheInfo, RobloxCacheValue } from "@/core/cache"
import { resolveTtl, type RobloxConfig } from "@/core/config"
import { cached, cachedByViewer, createHttp, validate } from "@/core/http"
import { extra, finish, found, settle } from "@/core/partial"
import { requireViewer } from "@/core/viewer"
import type { RobloxUsersApi } from "@/apis/users"
import { RobloxEmptyResponseSchema, type RobloxCursor } from "@/types/common"
import {
    RobloxBlockStatusesResponseSchema,
    RobloxCaptchaStatusSchema,
    RobloxCountResponseSchema,
    RobloxFollowingExistsResponseSchema,
    RobloxFollowPageSchema,
    RobloxFriendListResponseSchema,
    RobloxFriendPageRawSchema,
    RobloxFriendRequestPageSchema,
    RobloxFriendsMetadataSchema,
    RobloxFriendStatusesResponseSchema,
    RobloxOnlineFriendsResponseSchema,
    RobloxSetUserTagStatusSchema,
    RobloxTrustedFriendRequestPageSchema,
    RobloxUserTagsResponseSchema,
    RobloxUserTagStatusSchema,
    type RobloxBlockStatus,
    type RobloxCaptchaTokenRequest,
    type RobloxFollowingStatus,
    type RobloxFollowPageQuery,
    type RobloxFriendPage,
    type RobloxFriendRequestsQuery,
    type RobloxFriendSearchQuery,
    type RobloxFriendStatus,
    type RobloxOnlineFriend,
    type RobloxSetUserTagStatus,
    type RobloxTrustedFriendRequestsQuery,
    type RobloxUserFriends,
    type RobloxUserTag,
    type RobloxUserTagStatus,
} from "@/types/friends"
import type { RobloxAvatarThumbnailOptions, RobloxWithThumbnail } from "@/types/thumbnails"
import type { RobloxUser, RobloxUserId } from "@/types/users"
import * as z from "zod"

/** `.ttl({ friends: { ... } })`로 캐시할 수 있는 메서드. 배열을 받는 메서드는 항목 하나씩 캐시한다. */
export type RobloxFriendsCacheable =
    | "getFriends" | "getFriendCounts" | "getFollowerCounts" | "getFollowingCounts" | "getFollowers" | "getFollowings" | "getMetadata"
    // depend on the requesting account
    | "searchFriends" | "getFriendStatuses" | "getAreFriends" | "getFollowingStatuses" | "getBlockStatuses" | "getUserTags"
    | "getOnlineFriends" | "getInactiveFriends" | "getFriendRequests" | "getTrustedFriendRequests" | "getFriendRequestCount"

const ORIGIN = "https://friends.roblox.com"
const CONTACTS = "https://contacts.roblox.com"
const APIS = "https://apis.roblox.com"

/** /friends/find 한 페이지 최대 개수 (51부터 400 code 6) */
const FIND_PAGE_LIMIT = 50
/** 한 요청에 넣는 id 개수. statuses는 200까지, following-exists는 100까지 받았다 */
const MULTI_LIMIT = 100
/** batch-check-reciprocal-block 한 요청에 넣는 id 개수. 웹은 한두 명씩 묻는다; 한도는 확인하지 않아 보수적으로 잡았다 */
const BLOCK_CHECK_LIMIT = 50
/** get-tags 한 요청에 넣는 id 개수. 너무 많으면 400 code 8이다; 한도는 확인하지 않아 보수적으로 잡았다 */
const TAGS_LIMIT = 50


/** 한도는 2026-10 실측 (IP 단위) */
function countRoute(bucket: string, last: string[]): RobloxBatchRoute<RobloxUserId, number | null> {
    return {
        bucket, limit: 1, group: () => "",
        async send(http, [userId], onHeaders) {
            const res = await nullOn([400, 404], onHeaders, () => http()
                .path("append", "v1", "users", userId, ...last)
                .middlewares(captureHeaders(onHeaders))
                .middlewares(validate(RobloxCountResponseSchema))
                .request())
            return [res?.count ?? null]
        },
    }
}

/** 친구 id 목록. 한 번에 전부 주는 /friends(20회/분)와, 50개씩 넘기는 /friends/find(100회/분)는 같은 목록이다. */
const friendIdRoutes: RobloxBatchRoute<RobloxUserId, RobloxUserId[] | null>[] = [
    {
        bucket: "friends GET /v1/users/{id}/friends", limit: 1, group: () => "",
        async send(http, [userId], onHeaders) {
            const res = await nullOn([400], onHeaders, () => http()
                .path("append", "v1", "users", userId, "friends")
                .middlewares(captureHeaders(onHeaders))
                .middlewares(validate(RobloxFriendListResponseSchema))
                .request())
            return [res?.data.map(f => f.id) ?? null]
        },
    },
    {
        bucket: "friends GET /v1/users/{id}/friends/find", limit: 1, group: () => "",
        async send(http, [userId], onHeaders) {
            const ids: RobloxUserId[] = []
            let cursor: RobloxCursor | null = null
            do {
                const res = await nullOn([400], onHeaders, () => http()
                    .path("append", "v1", "users", userId, "friends", "find")
                    .query("append", cursor ? { limit: FIND_PAGE_LIMIT, cursor } : { limit: FIND_PAGE_LIMIT })
                    .middlewares(captureHeaders(onHeaders))
                    .middlewares(validate(RobloxFriendPageRawSchema))
                    .request())
                if (!res) return [null]
                ids.push(...res.PageItems.map(f => f.id))
                cursor = res.NextCursor
            } while (cursor)
            return [ids]
        },
    },
]

/** friends.roblox.com */
export class RobloxFriendsApi {
    private readonly http
    private readonly contactsHttp
    private readonly apisHttp
    private readonly friendIds
    private readonly friendCounts
    private readonly followerCounts
    private readonly followingCounts
    private readonly statuses
    private readonly areFriends
    private readonly followings
    private readonly blocks
    private readonly tags
    /** viewer → 인증된 내 id */
    private readonly me = new Map<string, Promise<RobloxUserId>>()

    constructor(private readonly config: RobloxConfig, private readonly users: RobloxUsersApi) {
        this.http = createHttp(config, ORIGIN)
        this.contactsHttp = createHttp(config, CONTACTS)
        // user-blocking-api는 브라우저 id 쿠키가 없으면 403이다
        this.apisHttp = createHttp(config, APIS, { browserTracker: true })
        this.friendIds = new RobloxBatcher(config, ORIGIN, friendIdRoutes)
        this.friendCounts = new RobloxBatcher(config, ORIGIN, [countRoute("friends GET /v1/users/{id}/friends/count", ["friends", "count"])])
        this.followerCounts = new RobloxBatcher(config, ORIGIN, [countRoute("friends GET /v1/users/{id}/followers/count", ["followers", "count"])])
        this.followingCounts = new RobloxBatcher(config, ORIGIN, [countRoute("friends GET /v1/users/{id}/followings/count", ["followings", "count"])])

        type Mine = { me: RobloxUserId, userId: RobloxUserId }
        const statusRoute: RobloxBatchRoute<Mine, RobloxFriendStatus | null> = {
            bucket: "friends GET /v1/users/{me}/friends/statuses", limit: MULTI_LIMIT, group: t => String(t.me),
            async send(http, targets, onHeaders) {
                const res = await http()
                    .path("append", "v1", "users", targets[0].me, "friends", "statuses")
                    .query("append", { userIds: targets.map(t => t.userId) })
                    .middlewares(captureHeaders(onHeaders))
                    .middlewares(validate(RobloxFriendStatusesResponseSchema))
                    .request()
                const byId = new Map(res.data.map(s => [s.id, s]))
                return targets.map(t => byId.get(t.userId) ?? null)
            },
        }
        this.statuses = new RobloxBatcher(config, ORIGIN, [statusRoute])
        // 친구인지만 알면 될 때는 multiget-are-friends(100개씩)와 statuses가 같은 답을 준다. 한도는 따로다.
        this.areFriends = new RobloxBatcher<Mine, boolean>(config, ORIGIN, [
            {
                bucket: "friends POST /v1/user/{me}/multiget-are-friends", limit: MULTI_LIMIT, group: t => String(t.me),
                async send(http, targets, onHeaders) {
                    const res = await http()
                        .path("append", "v1", "user", targets[0].me, "multiget-are-friends")
                        .body("replace", { targetUserIds: targets.map(t => t.userId) })
                        .middlewares(captureHeaders(onHeaders))
                        .middlewares(validate(z.object({ friendsId: z.array(z.number()) })))
                        .request()
                    const friends = new Set(res.friendsId)
                    return targets.map(t => friends.has(t.userId))
                },
            },
            mapRoute(statusRoute, s => s?.status === "Friends"),
        ])
        this.followings = new RobloxBatcher<Mine, RobloxFollowingStatus | null>(config, ORIGIN, [{
            bucket: "friends POST /v1/user/following-exists", limit: MULTI_LIMIT, group: t => String(t.me),
            async send(http, targets, onHeaders) {
                const res = await http()
                    .path("append", "v1", "user", "following-exists")
                    .body("replace", { targetUserIds: targets.map(t => t.userId) })
                    .middlewares(captureHeaders(onHeaders))
                    .middlewares(validate(RobloxFollowingExistsResponseSchema))
                    .request()
                const byId = new Map(res.followings.map(f => [f.userId, f]))
                return targets.map(t => byId.get(t.userId) ?? null)
            },
        }])
        // user-blocking-api는 브라우저 id 쿠키가 없으면 403이다
        this.blocks = new RobloxBatcher<Mine, RobloxBlockStatus | null>(config, APIS, [{
            bucket: "apis POST /user-blocking-api/v1/users/batch-check-reciprocal-block", limit: BLOCK_CHECK_LIMIT, group: t => String(t.me),
            async send(http, targets, onHeaders) {
                const res = await http()
                    .path("append", "user-blocking-api", "v1", "users", "batch-check-reciprocal-block")
                    .body("replace", { userIds: targets.map(t => t.userId), requesterId: targets[0].me })
                    .middlewares(captureHeaders(onHeaders))
                    .middlewares(validate(RobloxBlockStatusesResponseSchema))
                    .request()
                const byId = new Map(res.users.map(s => [s.userId, s]))
                return targets.map(t => byId.get(t.userId) ?? null)
            },
        }], { browserTracker: true })
        this.tags = new RobloxBatcher<Mine, string>(config, CONTACTS, [{
            bucket: "contacts POST /v1/user/get-tags", limit: TAGS_LIMIT, group: t => String(t.me),
            async send(http, targets, onHeaders) {
                const res = await http()
                    .path("append", "v1", "user", "get-tags")
                    .body("replace", { targetUserIds: targets.map(t => t.userId) })
                    .middlewares(captureHeaders(onHeaders))
                    .middlewares(validate(RobloxUserTagsResponseSchema))
                    .request()
                const byId = new Map(res.map(t => [t.targetUserId, t.targetUserTag ?? ""]))
                return targets.map(t => byId.get(t.userId) ?? "")
            },
        }])
    }

    private ttl(method: RobloxFriendsCacheable) {
        return resolveTtl(this.config, "friends", method)
    }

    /** 요청 계정의 id. 계정이 정해져 있지 않으면 에러 (requireViewer) */
    private async myId(): Promise<RobloxUserId> {
        const viewer = await requireViewer(this.config)
        let id = this.me.get(viewer)
        if (!id) {
            this.me.set(viewer, id = this.users.getAuthenticated().then(u => u.id))
            id.catch(() => this.me.delete(viewer))
        }
        return id
    }

    /** 항목 하나씩 캐시하며 보낸다. 실패한 항목은 null로 두고 errors에 모은다 */
    private each<R extends RobloxCacheValue<RobloxCacheInfo>>(method: RobloxFriendsCacheable, ids: readonly RobloxUserId[], load: (id: RobloxUserId) => Promise<R | null>) {
        return settle(ids, id => cached(this.config, { service: "friends", method, userId: id } as RobloxCacheInfo, this.ttl(method), () => load(id)))
    }

    // ── 공개 조회 ──────────────────────────────────────
    // 배열을 받는 메서드는 입력 순서로 돌려주고, 없는 유저는 뺀다.
    // 일부 항목이 실패하면 받은 결과를 담아 RobloxError(PARTIAL)를 던진다.

    /**
     * 유저들의 친구 목록. friends API는 이름을 빈 문자열로 주므로 users API로 이름을 채운다.
     * /friends와 /friends/find(50개씩 넘김)를 한도에 맞춰 나눠 쓴다. `thumbnail`을 주면 친구들의 아바타 썸네일도 붙인다.
     * 친구 목록을 받지 못한 유저만 실패로 친다. 이름을 받지 못한 친구는 목록에서 빠진다.
     */
    getFriends(userIds: readonly RobloxUserId[], opts: { thumbnail: true | RobloxAvatarThumbnailOptions }): Promise<RobloxUserFriends<RobloxWithThumbnail<RobloxUser>>[]>
    getFriends(userIds: readonly RobloxUserId[], opts?: { thumbnail?: undefined }): Promise<RobloxUserFriends[]>
    async getFriends(userIds: readonly RobloxUserId[], opts: { thumbnail?: true | RobloxAvatarThumbnailOptions } = {}): Promise<RobloxUserFriends[]> {
        const { values: lists, errors } = await this.each("getFriends", userIds, id => this.friendIds.load(String(id), id))
        const all = [...new Set(lists.flatMap(l => l ?? []))]
        const users: RobloxUser[] = await extra(opts.thumbnail
            ? this.users.getUsers(all, { thumbnail: opts.thumbnail })
            : this.users.getUsers(all))
        const byId = new Map(users.map(u => [u.id, u]))
        return finish(found(userIds.map((userId, i) => {
            const ids = lists[i]
            return ids ? { userId, friends: found(ids.map(id => byId.get(id) ?? null)) } : null
        })), errors)
    }

    /** GET /v1/users/{userId}/friends/count */
    async getFriendCounts(userIds: readonly RobloxUserId[]): Promise<{ userId: RobloxUserId, count: number }[]> {
        const { values, errors } = await this.each("getFriendCounts", userIds, id => this.friendCounts.load(String(id), id))
        return finish(found(userIds.map((userId, i) => values[i] === null ? null : { userId, count: values[i] })), errors)
    }

    /** GET /v1/users/{userId}/followers — 인증 필요. 항목은 id뿐이다 */
    getFollowers(userId: RobloxUserId, query: RobloxFollowPageQuery = {}) {
        return cached(this.config, { service: "friends", method: "getFollowers", userId, query }, this.ttl("getFollowers"), () => this.http()
            .path("append", "v1", "users", userId, "followers")
            .query("append", query)
            .middlewares(validate(RobloxFollowPageSchema))
            .request())
    }

    /** GET /v1/users/{userId}/followings — 인증 필요. 항목은 id뿐이다 */
    getFollowings(userId: RobloxUserId, query: RobloxFollowPageQuery = {}) {
        return cached(this.config, { service: "friends", method: "getFollowings", userId, query }, this.ttl("getFollowings"), () => this.http()
            .path("append", "v1", "users", userId, "followings")
            .query("append", query)
            .middlewares(validate(RobloxFollowPageSchema))
            .request())
    }

    /** GET /v1/users/{userId}/friends/search — 친구를 이름으로 찾는다. 인증 필요 */
    searchFriends(userId: RobloxUserId, query: RobloxFriendSearchQuery) {
        return cachedByViewer(this.config, viewer => ({ service: "friends", method: "searchFriends", viewer, userId, query }), this.ttl("searchFriends"), async (): Promise<RobloxFriendPage> => {
            const res = await this.http()
                .path("append", "v1", "users", userId, "friends", "search")
                .query("append", query)
                .middlewares(validate(RobloxFriendPageRawSchema))
                .request()
            return {
                previousPageCursor: res.PreviousCursor,
                nextPageCursor:     res.NextCursor,
                data:               res.PageItems.map(f => ({ id: f.id, hasVerifiedBadge: f.hasVerifiedBadge ?? null })),
            }
        })
    }

    /** GET /v1/metadata — 친구 페이지 설정과 대상의 이름 */
    getMetadata(targetUserId: RobloxUserId) {
        return cached(this.config, { service: "friends", method: "getMetadata", targetUserId }, this.ttl("getMetadata"), () => this.http()
            .path("append", "v1", "metadata")
            .query("append", { targetUserId })
            .middlewares(validate(RobloxFriendsMetadataSchema))
            .request())
    }

    // ── 요청 계정 기준 (인증 필요, 계정 고정) ─────────

    /** Caches item by item per requesting account. Failed items become null and are collected in errors */
    private mine<R extends RobloxCacheValue<RobloxCacheInfo>>(method: RobloxFriendsCacheable, ids: readonly RobloxUserId[], load: (id: RobloxUserId) => Promise<R | null>) {
        const ttl = this.ttl(method)
        return settle(ids, id => cachedByViewer(this.config, viewer => ({ service: "friends", method, viewer, userId: id }) as RobloxCacheInfo, ttl, () => load(id)))
    }

    /** GET /v1/users/{me}/friends/statuses — 나와의 관계 ("Friends", "RequestSent" 등) */
    async getFriendStatuses(userIds: readonly RobloxUserId[]): Promise<RobloxFriendStatus[]> {
        const me = await this.myId()
        const { values, errors } = await this.mine("getFriendStatuses", userIds, userId => this.statuses.load(`${me}:${userId}`, { me, userId }))
        return finish(found(values as (RobloxFriendStatus | null)[]), errors)
    }

    /** 나와 친구인지. multiget-are-friends와 statuses를 나눠 쓴다. */
    async getAreFriends(userIds: readonly RobloxUserId[]): Promise<{ userId: RobloxUserId, isFriend: boolean }[]> {
        const me = await this.myId()
        const { values, errors } = await this.mine("getAreFriends", userIds, userId => this.areFriends.load(`${me}:${userId}`, { me, userId }))
        return finish(found(userIds.map((userId, i) => values[i] === null ? null : { userId, isFriend: values[i] as boolean })), errors)
    }

    /** POST /v1/user/following-exists — 내가 팔로우하는지 / 나를 팔로우하는지 */
    async getFollowingStatuses(userIds: readonly RobloxUserId[]): Promise<RobloxFollowingStatus[]> {
        const me = await this.myId()
        const { values, errors } = await this.mine("getFollowingStatuses", userIds, userId => this.followings.load(`${me}:${userId}`, { me, userId }))
        return finish(found(values as (RobloxFollowingStatus | null)[]), errors)
    }

    /**
     * POST apis /user-blocking-api/v1/users/batch-check-reciprocal-block — 내가 차단했는지 / 나를 차단했는지.
     * 결과는 입력 순서이고, 서버가 답하지 않은 유저는 뺀다. 차단은 바로 바뀌므로 기본 TTL은 0이다.
     */
    async getBlockStatuses(userIds: readonly RobloxUserId[]): Promise<RobloxBlockStatus[]> {
        if (userIds.length === 0) return []
        const me = await this.myId()
        const { values, errors } = await this.mine("getBlockStatuses", userIds, userId => this.blocks.load(`${me}:${userId}`, { me, userId }))
        return finish(found(values as (RobloxBlockStatus | null)[]), errors)
    }

    /** POST contacts /v1/user/get-tags — 내가 붙인 별명. 입력 순서이고, 별명이 없으면 `tag`가 ""다 */
    async getUserTags(userIds: readonly RobloxUserId[]): Promise<RobloxUserTag[]> {
        if (userIds.length === 0) return []
        const me = await this.myId()
        const { values, errors } = await this.mine("getUserTags", userIds, userId => this.tags.load(`${me}:${userId}`, { me, userId }))
        return finish(found(userIds.map((userId, i) => values[i] === null ? null : { userId, tag: values[i] as string })), errors)
    }

    /** GET contacts /v1/user/tag/validate — 저장하지 않고 별명을 쓸 수 있는지만 본다 */
    async validateUserTag(tag: string): Promise<RobloxUserTagStatus> {
        const res = await this.contactsHttp()
            .path("append", "v1", "user", "tag", "validate")
            .query("append", { alias: tag })
            .middlewares(validate(z.object({ status: RobloxUserTagStatusSchema })))
            .request()
        return res.status
    }

    /** GET /v1/users/{me}/friends/online — 지금 접속 중인 내 친구와 위치 */
    getOnlineFriends() {
        return cachedByViewer(this.config, viewer => ({ service: "friends", method: "getOnlineFriends", viewer }), this.ttl("getOnlineFriends"), async (): Promise<RobloxOnlineFriend[]> => {
            const me = await this.myId()
            const res = await this.http()
                .path("append", "v1", "users", me, "friends", "online")
                .middlewares(validate(RobloxOnlineFriendsResponseSchema))
                .request()
            return res.data
        })
    }

    /** GET /v1/users/{me}/friends/inactive — 오래 접속하지 않은 내 친구 */
    getInactiveFriends() {
        return cachedByViewer(this.config, viewer => ({ service: "friends", method: "getInactiveFriends", viewer }), this.ttl("getInactiveFriends"), async (): Promise<RobloxUserId[]> => {
            const me = await this.myId()
            const res = await this.http()
                .path("append", "v1", "users", me, "friends", "inactive")
                .middlewares(validate(RobloxFriendListResponseSchema))
                .request()
            return res.data.map(f => f.id)
        })
    }

    /** GET /v1/my/friends/requests — 받은 친구 요청 */
    getFriendRequests(query: RobloxFriendRequestsQuery = {}) {
        return cachedByViewer(this.config, viewer => ({ service: "friends", method: "getFriendRequests", viewer, query }), this.ttl("getFriendRequests"), () => this.http()
            .path("append", "v1", "my", "friends", "requests")
            .query("append", query)
            .middlewares(validate(RobloxFriendRequestPageSchema))
            .request())
    }

    /** GET /v1/my/trusted-friends/requests — 받은 신뢰하는 친구 요청 */
    getTrustedFriendRequests(query: RobloxTrustedFriendRequestsQuery = {}) {
        return cachedByViewer(this.config, viewer => ({ service: "friends", method: "getTrustedFriendRequests", viewer, query }), this.ttl("getTrustedFriendRequests"), () => this.http()
            .path("append", "v1", "my", "trusted-friends", "requests")
            .query("append", query)
            .middlewares(validate(RobloxTrustedFriendRequestPageSchema))
            .request())
    }

    /** 받은 요청 수. `unseen`이면 아직 보지 않은 것만 (/my/new-friend-requests/count) */
    getFriendRequestCount(opts: { unseen?: boolean, trusted?: boolean } = {}) {
        const unseen = opts.unseen ?? false
        const trusted = opts.trusted ?? false
        return cachedByViewer(this.config, viewer => ({ service: "friends", method: "getFriendRequestCount", viewer, unseen, trusted }), this.ttl("getFriendRequestCount"), async (): Promise<number> => {
            const path = unseen
                ? ["v1", "my", "new-friend-requests", "count"]
                : ["v1", "user", trusted ? "trusted-friend-requests" : "friend-requests", "count"]
            const res = await this.http()
                .path("append", ...path)
                .middlewares(validate(RobloxCountResponseSchema))
                .request()
            return res.count
        })
    }

    // ── 쓰기 ───────────────────────────────────────────
    // 문서에 없는 엔드포인트(request-friendship 등)는 실측으로 확인했다.

    /** POST /v1/users/{userId}/request-friendship — 계정에 따라 챌린지(캡차)를 요구하며 403이 난다 */
    async sendFriendRequest(userId: RobloxUserId): Promise<void> {
        await this.http()
            .path("append", "v1", "users", userId, "request-friendship")
            .body("replace", {})
            .middlewares(validate(z.unknown()))
            .request()
    }

    /** POST /v1/users/{userId}/accept-friend-request */
    async acceptFriendRequest(userId: RobloxUserId): Promise<void> {
        await this.http()
            .path("append", "v1", "users", userId, "accept-friend-request")
            .body("replace", {})
            .middlewares(validate(RobloxEmptyResponseSchema))
            .request()
    }

    /** POST /v1/users/{userId}/decline-friend-request */
    async declineFriendRequest(userId: RobloxUserId): Promise<void> {
        await this.http()
            .path("append", "v1", "users", userId, "decline-friend-request")
            .body("replace", {})
            .middlewares(validate(RobloxEmptyResponseSchema))
            .request()
    }

    /** POST /v1/user/friend-requests/decline-all */
    async declineAllFriendRequests(): Promise<void> {
        await this.http()
            .path("append", "v1", "user", "friend-requests", "decline-all")
            .body("replace", {})
            .middlewares(validate(z.unknown()))
            .request()
    }

    /** POST /v1/users/{userId}/unfriend */
    async unfriend(userId: RobloxUserId): Promise<void> {
        await this.http()
            .path("append", "v1", "users", userId, "unfriend")
            .body("replace", {})
            .middlewares(validate(RobloxEmptyResponseSchema))
            .request()
    }

    /** POST /v1/users/{userId}/follow — 캡차가 필요하면 `isCaptchaRequired`가 true로 온다 */
    follow(userId: RobloxUserId, captcha: RobloxCaptchaTokenRequest = {}) {
        return this.http()
            .path("append", "v1", "users", userId, "follow")
            .body("replace", captcha)
            .middlewares(validate(RobloxCaptchaStatusSchema))
            .request()
    }

    /** POST /v1/users/{userId}/unfollow */
    async unfollow(userId: RobloxUserId): Promise<void> {
        await this.http()
            .path("append", "v1", "users", userId, "unfollow")
            .body("replace", {})
            .middlewares(validate(RobloxEmptyResponseSchema))
            .request()
    }

    /** POST friends /v1/users/{userId}/create-trusted-friend-link — 신뢰하는 친구 초대 링크를 만든다 */
    async createTrustedFriendLink(userId: RobloxUserId): Promise<string> {
        const res = await this.http()
            .path("append", "v1", "users", userId, "create-trusted-friend-link")
            .body("replace", {})
            .middlewares(validate(z.object({ link: z.string() })))
            .request()
        return res.link
    }

    // 아래 세 가지는 문서에 없다. roblox.com 프로필 화면이 부르는 것을 따랐다 (2026-12). 받은 요청을 거절하는 요청은 웹에도 없다.

    /** POST /v1/users/{userId}/send-trusted-friend-request — 할 수 있는지는 `users.getTrustedFriendAction`으로 먼저 본다 */
    async sendTrustedFriendRequest(userId: RobloxUserId): Promise<void> {
        await this.http()
            .path("append", "v1", "users", userId, "send-trusted-friend-request")
            .body("replace", {})
            .middlewares(validate(z.unknown()))
            .request()
    }

    /** POST /v1/users/{userId}/accept-trusted-friend-request */
    async acceptTrustedFriendRequest(userId: RobloxUserId): Promise<void> {
        await this.http()
            .path("append", "v1", "users", userId, "accept-trusted-friend-request")
            .body("replace", {})
            .middlewares(validate(z.unknown()))
            .request()
    }

    /** POST /v1/users/{userId}/remove-trusted-friend — 신뢰만 풀고 친구는 남는다 */
    async removeTrustedFriend(userId: RobloxUserId): Promise<void> {
        await this.http()
            .path("append", "v1", "users", userId, "remove-trusted-friend")
            .body("replace", {})
            .middlewares(validate(z.unknown()))
            .request()
    }

    /** POST contacts /v1/user/tag — 친구 목록에서 그 유저 옆에 보이는 나만의 별명. "Moderated"면 저장되지 않았다 */
    async setUserTag(userId: RobloxUserId, tag: string): Promise<RobloxSetUserTagStatus> {
        const res = await this.contactsHttp()
            .path("append", "v1", "user", "tag")
            .body("replace", { targetUserId: userId, userTag: tag })
            .middlewares(validate(z.object({ status: RobloxSetUserTagStatusSchema })))
            .request()
        return res.status
    }

    /** POST apis /user-blocking-api/v1/users/{userId}/block-user — 응답은 안내 문자열이다 */
    async block(userId: RobloxUserId): Promise<void> {
        await this.apisHttp()
            .path("append", "user-blocking-api", "v1", "users", userId, "block-user")
            .body("replace", {})
            .middlewares(validate(z.unknown()))
            .request()
    }

    /** POST apis /user-blocking-api/v1/users/{userId}/unblock-user */
    async unblock(userId: RobloxUserId): Promise<void> {
        await this.apisHttp()
            .path("append", "user-blocking-api", "v1", "users", userId, "unblock-user")
            .body("replace", {})
            .middlewares(validate(z.unknown()))
            .request()
    }

    /** POST /v1/my/friends/refresh-qr-session — QR 친구 추가 세션 갱신 */
    async refreshQrSession(): Promise<boolean> {
        const res = await this.http()
            .path("append", "v1", "my", "friends", "refresh-qr-session")
            .body("replace", {})
            .middlewares(validate(z.object({ Success: z.boolean() })))
            .request()
        return res.Success
    }

    /** GET /v1/my/friends/{userId}/check-qr-session — QR로 친구가 됐는지 */
    checkQrSession(userId: RobloxUserId) {
        return this.http()
            .path("append", "v1", "my", "friends", userId, "check-qr-session")
            .middlewares(validate(z.boolean()))
            .request()
    }
}
