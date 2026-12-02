# Firestore Security Rules Specification

## 1. Data Invariants
- Every user profile document at `/users/{userId}` can only be read, created, updated, or deleted by the verified authenticated user matching `userId == request.auth.uid`.
- Every custom instruction at `/users/{userId}/instructions/{instructionId}` must belong to its parent `{userId}` (`ownerId == request.auth.uid == userId`), enforce a valid ID regex (`^[a-zA-Z0-9_\\-]+$`), verify parent profile existence via `exists(/databases/$(database)/documents/users/$(userId))`, and enforce immutable `ownerId` and `createdAt`.
- Every custom function tool at `/users/{userId}/tools/{toolId}` must belong to `{userId}`, validate tool name regex (`^[a-zA-Z_][a-zA-Z0-9_]*$`), enforce strict string length limits, and prohibit shadow fields via `hasOnly()`.
- Every stored file metadata record at `/users/{userId}/files/{fileId}` must belong to `{userId}`, link to a valid parent `/users/{userId}` document via `exists()`, prohibit shadow fields and binary blobs (sizeBytes <= 200 MB metadata only; summary <= 4000 chars), and preserve immutable `id`, `ownerId`, `sha256`, and `createdAt`.
- Every archived overflow memory chunk at `/users/{userId}/memory/{memoryId}` must belong to `{userId}`, enforce `turnEnd >= turnStart`, bound `digest <= 32000` chars and `keywords <= 1000` chars, link to parent `/users/{userId}` via `exists()`, and keep `id`, `ownerId`, `threadId`, `turnStart`, and `createdAt` immutable.
- Every synced conversation thread at `/users/{userId}/threads/{threadId}` must belong to `{userId}`, enforce `retention in ['5m', '1h', '24h', 'permanent']` (never persisting incognito/`session` threads), store `messages` as a native list capped at `<= 200` message maps, link to parent `/users/{userId}` via `exists()`, enforce `title <= 200`, `modelId <= 64`, `systemInstruction <= 16000`, and keep `id`, `ownerId`, `createdAtMs`, and `createdAt` immutable.
- All `list` operations explicitly verify `resource.data.ownerId == request.auth.uid` without issuing `get()` or `exists()` reads.
- `test/connection` document is covered by the global default-deny catch-all (`allow read, write: if false`).

## 2. Dirty Dozen Adversarial Payloads (Expected: PERMISSION_DENIED)
1. Unauthenticated read on `/users/user_123`
2. Authenticated non-owner (`uid: attacker`) `get` on `/users/user_123` (PII protection)
3. Unverified email (`email_verified: false`) `create` on `/users/user_123`
4. Shadow field injection (`isAdmin: true`) in `/users/user_123` `create`
5. Spoofed `uid` (`uid: "other_uid"`) inside `/users/user_123` `create`
6. Forged client `createdAt` timestamp not equal to `request.time`
7. Updating immutable `createdAt`, `createdAtMs`, or `uid` on `/users/user_123` or `/threads/{threadId}`
8. Value poisoning with 50KB `displayName` string on `/users/user_123`
9. Malicious oversized document ID (`> 128 chars`) on `/users/{userId}/instructions/{longId}`
10. Creating file/memory/thread record without parent `/users/{userId}` document existing, or passing `messages` with `> 200` items or non-map items in `/threads`
11. Invalid function tool name containing spaces or dashes (`"bad tool!"`), or injecting raw 900KB `summary`/`digest` payload into `/files` or `/memory`
12. Cross-tenant `list` attempt by querying `/users/victim/tools`, `/users/victim/files`, `/users/victim/memory`, or `/users/victim/threads` as `attacker`

