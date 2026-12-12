# Security Specification — ABIT FFYT GUILD BOTS

## Data Invariants
1. A `UserProfile` document at `/users/{userId}` can only be created, read, or updated by the authenticated user whose `request.auth.uid == userId`, with `incoming().uid == request.auth.uid`, strict key allowlists, and server timestamps (`request.time`).
2. A `UserSession` document at `/users/{userId}/sessions/{sessionId}` requires the parent `/users/{userId}` document to exist (Master Gate), and can only be accessed by `userId == request.auth.uid` or an explicitly verified admin.
3. No user can escalate privileges by writing to `/admins/{adminId}` or adding unauthorized fields (`isAdmin`, `role`) to `/users/{userId}`.
4. All `allow list` queries explicitly enforce ownership (`resource.data.uid == request.auth.uid`) or verified admin status.

## Dirty Dozen Adversarial Payloads (Must Return PERMISSION_DENIED)
1. Unauthenticated read of `/users/user123`.
2. Unauthenticated write to `/users/user123`.
3. Cross-user read: `uid = "attacker"` reading `/users/victim`.
4. Identity spoofing on create: `uid = "attacker"` creating `/users/attacker` with `data.uid = "victim"`.
5. Shadow field injection: `uid = "user123"` creating `/users/user123` with extra `{ isAdmin: true }`.
6. Timestamp tampering: creating `/users/user123` with a forged past/future `createdAt` instead of `request.time`.
7. Oversized ID injection: creating `/users/{150-char-id}`.
8. Immutable field mutation: updating `uid` or `createdAt` on `/users/user123`.
9. Unverified admin email spoof: `email = "abitbot8@gmail.com"` with `email_verified = false`.
10. Orphaned session write: creating `/users/user123/sessions/sess1` before parent `/users/user123` exists.
11. Unauthorized privilege escalation: user creating `/admins/user123`.
12. Blanket list scraping: user listing `/users` collection without `uid == request.auth.uid`.
