# Encrypted Secrets Vault — Feature Documentation

> End-to-end, zero-knowledge encryption for the Markdown editor. Users can flip
> any document into "encrypted mode"; its content is encrypted **in the browser**
> before it ever reaches the API, and the database only ever stores ciphertext.
> The key is derived from a **vault passphrase** the server never receives and
> cannot reset.

- **Status:** implemented (v1), plus the toggle fixes listed in
  [§12.1](#121-bugs-fixed-since-v1)
- **Where:** on `main`. v1 was merged in PR #1 (`refactor/layout-shift`), the
  toggle fixes in PR #2 (`fix/vault-encryption-toggle`).
- **Scope:** per-document encryption toggle inside the existing tabbed editor
- **Security claim this enables:** *"Your encrypted secrets are locked with a key
  derived from a passphrase we never receive. We cannot decrypt them, and we
  cannot reset the passphrase."*

---

## Table of contents

1. [Overview](#1-overview)
2. [Security & threat model](#2-security--threat-model)
3. [Cryptographic design](#3-cryptographic-design)
4. [The runtime flows](#4-the-runtime-flows)
5. [Data model changes](#5-data-model-changes)
6. [API reference](#6-api-reference)
7. [Client architecture](#7-client-architecture)
8. [File-by-file change log](#8-file-by-file-change-log)
9. [Dependencies added](#9-dependencies-added)
10. [Design decisions & rationale](#10-design-decisions--rationale)
11. [Verification performed](#11-verification-performed)
12. [Known limitations](#12-known-limitations)
13. [Future work](#13-future-work)
14. [How to use / operate](#14-how-to-use--operate)

---

## 1. Overview

### What was added

A per-entry **"encrypted mode"** for the Markdown editor. Any tab can be toggled
to encrypted; from that point its content is stored as an opaque
`{ nonce, ciphertext }` blob. Reading it back requires the vault to be
**unlocked** with the user's vault passphrase, which happens entirely in the
browser.

The feature is deliberately **orthogonal to authentication**:

| Concern | Mechanism | Answers |
| --- | --- | --- |
| *Who is this user?* | Existing JWT auth (unchanged) | Which blobs a user may fetch |
| *Can anyone but the user read this content?* | New vault encryption | Whether the content is readable at all |

The JWT layer gates **access to blobs**. The vault passphrase gates **readability
of blobs**. The two secrets are independent by design — the vault passphrase is
never the login password.

### The non-negotiable rule

> **All cryptographic operations — key derivation, encryption, decryption —
> happen exclusively in the browser.** The moment the passphrase, the derived
> key, or any plaintext secret touches the server (API route, Server Component,
> middleware), the zero-knowledge guarantee is broken.

The server's only role is to **store and return opaque blobs** and enforce the
existing JWT authorization. It is a dumb pass-through.

### High-level shape

```
┌─────────────────────────── BROWSER (trusted) ───────────────────────────┐
│                                                                          │
│  passphrase ──Argon2id(salt)──▶ 32-byte key ──held in VaultProvider mem  │
│                                        │                                 │
│           plaintext ──secretbox(key, fresh nonce)──▶ { nonce, ciphertext}│
│                                        │                                 │
└────────────────────────────────────────┼────────────────────────────────┘
                                          │  only opaque blobs cross here
┌────────────────────────── SERVER (untrusted) ───────────────────────────┐
│  /api/vault, /api/markdown  →  MongoDB stores { nonce, ciphertext }      │
│  never sees: passphrase, key, or plaintext                               │
└──────────────────────────────────────────────────────────────────────────┘
```

---

## 2. Security & threat model

### What this protects against

- **A malicious or compromised server operator.** They can read the database and
  every API request/response and still cannot decrypt content — they never
  receive the passphrase or key.
- **A database leak / stolen backup.** Dumped documents are ciphertext. Recovering
  plaintext requires the passphrase; Argon2id makes offline brute-force expensive,
  and the strength gate (see below) raises the floor on passphrase entropy.
- **Network interception of the app's own API traffic.** Request bodies for
  encrypted docs contain only `{ nonce, ciphertext }`.

### What this does *not* protect against (be honest about these)

- **XSS in the browser while the vault is unlocked.** The derived key lives in JS
  memory during a session; a script-injection vulnerability could read it or the
  decrypted plaintext. E2EE narrows the trust boundary to the client but does not
  eliminate client-side risk. **Keeping the app XSS-free remains essential.**
- **A malicious *frontend* deploy.** Because the crypto runs in code the server
  serves, an operator who ships hostile JavaScript could exfiltrate the passphrase
  at entry time. This is the inherent limit of browser-delivered E2EE (true of
  Bitwarden/Proton web apps too). Native/extension clients reduce this; out of
  scope here.
- **Metadata.** See [§2.1](#21-what-remains-visible-to-the-server).
- **A forgotten passphrase.** There is **no reset**. Forgetting it means the
  encrypted content is permanently unrecoverable. This is a property of the model,
  not a bug — and it is surfaced prominently at setup.

### 2.1 What remains visible to the server

Encrypting content does **not** hide everything. The server (and thus a DB leak)
can still see:

| Visible to server | Why | Could be hidden by |
| --- | --- | --- |
| Document **title** | Kept plaintext to render the tab bar & enable listing/search | Encrypting titles (future work) |
| Document **existence & count** | Rows exist in the collection | Padding / decoy entries (not planned) |
| **Timestamps** (`createdAt`, `updatedAt`) | Stored in clear | — |
| **Ownership** (`user` id) | Required for JWT-gated access | — |
| Approximate **content length** | Ciphertext length ≈ plaintext length | Length padding (not planned) |
| The fact a doc **is encrypted** | `encrypted` flag | — |

The vault salt, KDF params, and verifier are also stored in clear. **This is
safe** — they are public inputs; none of them reveals the passphrase.

One caveat: whoever holds the verifier (a DB dump, or a stolen access token
calling `GET /api/vault`) can **test passphrase guesses offline**, without the
server noticing. That is inherent to any scheme where the browser checks the
passphrase on its own; it is bounded by Argon2id's per-guess cost and the
strength gate. [§3.4](#34-the-verifier-how-unlock-is-checked-without-the-server)
explains why.

---

## 3. Cryptographic design

All crypto is implemented in **[`lib/vault/crypto.ts`](../lib/vault/crypto.ts)**
using a single vetted library, `libsodium-wrappers-sumo`. Nothing is hand-rolled.

### 3.1 Primitives

| Role | Primitive | libsodium call | Notes |
| --- | --- | --- | --- |
| Key derivation (KDF) | **Argon2id** | `crypto_pwhash` with `ALG_ARGON2ID13` | Memory-hard, GPU/ASIC-resistant |
| Symmetric cipher | **XSalsa20-Poly1305** (`secretbox`) | `crypto_secretbox_easy` / `_open_easy` | Authenticated: decrypt fails loudly on tamper/wrong key |
| Randomness | libsodium CSPRNG | `randombytes_buf` | Salt, nonces, generated passphrase |
| Encoding | Base64 (`ORIGINAL` variant) | `to_base64` / `from_base64` | All blobs stored as base64 strings |

### 3.2 Parameters

- **Salt:** 16 bytes (`crypto_pwhash_SALTBYTES`), random per user, base64.
- **Derived key:** 32 bytes (`crypto_secretbox_KEYBYTES`).
- **Nonce:** 24 bytes (`crypto_secretbox_NONCEBYTES`), **fresh random per
  encryption** — never reused with the same key. The salt and the nonce are easy
  to confuse; [§3.8](#38-salt-vs-nonce) compares them.
- **KDF cost:** `OPSLIMIT_INTERACTIVE` + `MEMLIMIT_INTERACTIVE` (~64 MB).
  Measured derive time ≈ **142 ms** on the dev machine.
  - The three cost values (`opsLimit`, `memLimit`, `alg`) are **stored on the User
    document** (`vaultKdf`) alongside the salt, so they can be raised in the future
    without breaking vaults created under the old params.
    [§3.7](#37-kdf-agility-why-the-cost-parameters-are-stored-per-user) explains why.

### 3.3 The derivation formula

```
passphrase + salt ──Argon2id(ops, mem, alg)──▶ 32-byte key
plaintext ──secretbox(key, random 24-byte nonce)──▶ { nonce, ciphertext }
```

### 3.4 The verifier (how "unlock" is checked without the server)

#### The problem it solves

**Argon2id never reports a wrong passphrase.** It is a deterministic function:
any input string produces *some* 32-byte key. A mistyped passphrase yields a
different key that looks exactly as valid as the right one.

So at unlock the browser needs to answer *"is this the right key?"* before it
trusts the key. Using a wrong key unchecked would cause two failures:

- Every encrypted doc would fail to decrypt, and the app couldn't tell a typo
  apart from corrupted data.
- Worse, the next auto-save would re-encrypt the open doc under the wrong key.
  From then on that doc would open only with the mistyped passphrase — silent
  data loss.

#### Why the usual answer doesn't apply

A login form answers "is this password right?" **on the server**: the client
sends the password, and the server compares it with a stored bcrypt hash. The
vault can't do that. The passphrase must never reach the server, and a server
that checks a passphrase has, by definition, seen it. The check has to run in
the browser, using only material the server is allowed to hold.

#### The mechanism: seal a known message once, try to open it later

At **setup** (`setup()` in [`hooks/useVault.tsx`](../hooks/useVault.tsx)),
right after deriving the real key:

```
key      = Argon2id(passphrase, salt, kdf)
verifier = secretbox("vault-ok", key, random 24-byte nonce)   // → { nonce, ciphertext }
```

The verifier is stored on the User as `vaultVerifier`. Think of it as a locked
box holding a note whose contents everyone already knows: `"vault-ok"`
(`VAULT_VERIFIER_PLAINTEXT`).

At **unlock** (`unlock()` in the same file):

```
candidate = Argon2id(typedPassphrase, vaultSalt, vaultKdf)   // same salt + params as setup
ok        = verifyKey(vaultVerifier, candidate)
```

- **Right passphrase** → same salt, same params → same key → the box opens and
  the note reads `"vault-ok"` → the key is kept in memory; the vault is unlocked.
- **Wrong passphrase** → different key → the box won't open →
  **"Incorrect passphrase."** Nothing is kept.

#### What the verifier decrypts to

`vaultVerifier`, the `{ nonce, ciphertext }` pair on `User`, **is** the sealed
`"vault-ok"`. It is written once at setup and never rewritten.

Decrypting it has exactly two possible outcomes:

| Key used | Result |
| --- | --- |
| Correct (right passphrase) | Exactly `"vault-ok"`, every time |
| Wrong (any other passphrase) | **No string at all.** libsodium throws before releasing any plaintext, and `verifyKey` returns `false` |

There is no third outcome in which it "decrypts to some other string". The
Poly1305 tag (next section) makes a wrong key fail outright instead of
producing garbage.

Every user's verifier seals the same text, yet the **stored bytes differ for
each user**, because the ciphertext depends on that user's key and on a random
nonce. Comparing verifiers across users therefore reveals nothing.

The verifier is the opposite of a document's blob:

| | `User.vaultVerifier` | `MarkdownDoc.content` + `nonce` |
| --- | --- | --- |
| Plaintext | Fixed and known in advance: `"vault-ok"` | The user's markdown; can be anything |
| Written | Once, at setup | On every save, with a fresh nonce |
| Purpose | Test whether a key is right | Store content |

The fixed, known plaintext is exactly what makes the verifier work as a test:
the browser knows in advance what it should see.

#### The two failure paths in `verifyKey`

```ts
export async function verifyKey(verifier, key) {
  try {
    const decrypted = await decryptString(verifier, key);  // ① throws on a wrong key
    return decrypted === VAULT_VERIFIER_PLAINTEXT;          // ② string compare
  } catch {
    return false;
  }
}
```

1. **Poly1305 authentication failure — the path a wrong passphrase actually
   takes.** `secretbox` doesn't just scramble the data; it appends a 16-byte
   Poly1305 **authentication tag**, a tamper seal computed *with the key*.
   `crypto_secretbox_open_easy` recomputes that tag with the key it was given
   **before** releasing any plaintext. A wrong key never reproduces the tag, so
   libsodium throws and returns nothing; the `catch` turns that into `false`.
   This is also why the vault can never "decrypt into garbage": with
   authenticated encryption a wrong key yields an error, never scrambled output.
2. **The `=== "vault-ok"` comparison — belt and braces.** If the tag verified,
   the key is right and the plaintext *is* `"vault-ok"`. The comparison only
   matters if a verifier were ever sealed over a different string (a bug, or a
   future format change). In practice ① catches every wrong passphrase.

#### "The server is never asked"

Unlock makes **no network request**. `vaultSalt`, `vaultKdf` and
`vaultVerifier` were fetched once by `VaultProvider` (`GET /api/vault`) when the
page loaded; the derive → verify → accept loop then runs entirely in the
browser. The server couldn't do the check even if it tried: it holds the locked
box but not the key, and it never receives the passphrase.

#### Is a public, known plaintext a weakness?

Not for the cipher. XSalsa20-Poly1305 resists known-plaintext attacks: knowing
what is inside the box reveals nothing about the key.

What the verifier *does* hand anyone who holds it is an **offline guessing
oracle**: guess a passphrase, run Argon2id, try the box, repeat — with no
server to rate-limit them. That exposure is inherent. Any scheme that lets a
browser check a passphrase on its own gives an attacker the same ability, and a
single encrypted doc would serve just as well as the verifier. It is bounded by:

- the **per-guess cost** of Argon2id (~64 MB of memory and ~140 ms each, see
  §3.2), and
- the **zxcvbn strength floor** at setup (§7.2), which keeps the search space
  large.

#### Why a dedicated verifier instead of test-decrypting a real document?

- A user can have **zero** encrypted docs (right after setup, or after turning
  encryption off everywhere). The verifier always exists.
- It is tiny (8 bytes of plaintext + a 16-byte tag) and cheap to check.
- It keeps *"is the passphrase right?"* separate from *"is this doc intact?"*.
  Unlock succeeds on the verifier alone, so a corrupted doc surfaces as
  "Failed to decrypt this document." rather than masquerading as a wrong
  passphrase.

### 3.5 Public API of `crypto.ts`

| Export | Purpose |
| --- | --- |
| `getSodium()` | Lazily import libsodium (WASM) and await `ready`, once. |
| `defaultKdfParams()` | Return the INTERACTIVE Argon2id params. |
| `generateSalt()` | Random 16-byte salt, base64. |
| `deriveKey(passphrase, saltB64, params)` | Argon2id → 32-byte `Uint8Array` key. |
| `encryptString(plaintext, key)` | → `{ nonce, ciphertext }` (both base64). |
| `decryptString(blob, key)` | → plaintext; **throws** on wrong key/tamper. |
| `makeVerifier(key)` | Seal the `"vault-ok"` constant. |
| `verifyKey(verifier, key)` | `true`/`false` — does this key open the verifier? |
| `generatePassphrase()` | 160-bit recovery-style key (see §3.6). |
| `VAULT_VERIFIER_PLAINTEXT` | The `"vault-ok"` constant. |
| Types `KdfParams`, `CipherBlob` | Shared shapes. |

### 3.6 The "generate a strong passphrase" option

`generatePassphrase()` produces **20 random bytes (160 bits)** encoded in
**Crockford base32** (alphabet excludes `I/L/O/U` to avoid visual ambiguity) and
grouped into dash-separated blocks, e.g. `K7QF2-9WXMB-3RTHV-8NPZ4-…`. This doubles
as a **recovery-key** style option: the user copies and stores it. zxcvbn scores
it at maximum strength.

### 3.7 KDF agility: why the cost parameters are stored per user

#### Every input changes the key

The key is never stored. It is re-derived on every unlock:

```
key = Argon2id(passphrase, salt, opsLimit, memLimit, alg)
```

Change **any** input and the output is a completely different key, including
the cost parameters and the algorithm, not just the passphrase and the salt.
Unlock must therefore use exactly the values that were used at setup.

#### What would break if they were hardcoded

Suppose the code hardcoded `INTERACTIVE`, and a later release raised it to
`MODERATE` because devices got faster:

1. An existing user types their **correct** passphrase.
2. The new code derives with `MODERATE` and gets a different key.
3. The verifier won't open, so the user sees **"Incorrect passphrase."**
4. Every encrypted doc stays unreadable until the old numbers are shipped back.

#### What "KDF agility" means

**KDF agility** is the ability to change a key-derivation function's settings,
or even its algorithm, for *new* vaults without breaking *existing* ones.
Storing the parameters with each vault provides it:

- `setup()` records whatever defaults are in force at that moment
  (`defaultKdfParams()`).
- `unlock()` derives with what is **stored** (`status.vaultKdf`), never with the
  current defaults.

So changing `defaultKdfParams()` affects only vaults created afterwards.

#### Why per user and not one global value

Today every user holds identical values, so per-user storage looks redundant.
The values diverge as soon as the defaults change: a vault created before the
change and one created after need different settings, and a single global value
can't describe both. Each user's `vaultKdf` is the record of the settings
**their** vault was created with. Users don't choose these values. Per-user
storage also leaves room to give individual users stronger settings later
(§13.4).

#### Why `alg` is stored too

libsodium's `crypto_pwhash_ALG_DEFAULT` is documented as the currently
recommended algorithm, which can change between library versions. The code pins
`ALG_ARGON2ID13` explicitly, and storing it as well means a later code change
can't silently switch the algorithm under existing vaults.

#### The same idea in the login password, done implicitly

bcrypt has the same need and solves it by **embedding** its parameters in the
string it stores. `User.password` holds hashes like this:

```
$2b$12$Qn9CcjQS.9O/DYf3PNHEsO40UvYBFciz1aralcSbqqeBQwl9dwN7.
```

| Part | Meaning |
| --- | --- |
| `$2b$` | bcrypt version |
| `12$` | cost: 2¹² rounds, from `bcrypt.genSalt(12)` |
| next 22 chars | the salt |
| last 31 chars | the hash itself |

`bcrypt.compare()` reads the cost and salt back out of the stored string before
hashing the candidate password. Raising `genSalt(12)` to `genSalt(13)` therefore
changes only *new* hashes; old ones keep verifying at cost 12. No separate
"cost" column is needed, because the `password` field *is* the cost column.
Argon2's standard encoded form does the same
(`$argon2id$v=19$m=65536,t=2,p=1$<salt>$<hash>`).

The vault can't use that trick. It calls libsodium's raw `crypto_pwhash`, which
returns a bare 32-byte key rather than a self-describing string, and that key is
the secret, so it is never stored. The parts bcrypt would embed (salt and cost)
are therefore stored explicitly as `vaultSalt` and `vaultKdf`.

#### Alternative: a version number

Another way to get agility is to store `kdfVersion: 1` and keep a table in code
(`1 → INTERACTIVE`, `2 → MODERATE`, …).

- **Pro:** smaller, and the parameter choices stay in reviewed code.
- **Con:** old table entries can never be deleted, and the stored value no
  longer explains itself.

Storing the three raw numbers costs a few bytes, explains itself, and leaks
nothing: like the salt, they are public inputs.

#### What this does not give you: cheap upgrades of existing vaults

Stored parameters keep **old vaults working** under new defaults. Moving an
**existing** vault onto new parameters is a different problem. New parameters
derive a new key, and under the current design that key encrypts content
directly, so every encrypted doc would have to be decrypted and re-encrypted.
That is the same work as changing the passphrase (§13.1(a)). It becomes a
one-blob operation only with the wrapped-master-key design of §13.1(b), where
the KDF output protects nothing but one random master key.

### 3.8 Salt vs nonce

Both values are random, public and stored in the database, which makes them easy
to mix up. They feed different primitives and follow opposite rules: **the salt
must never change, and the nonce must never repeat.**

| | Salt | Nonce |
|---|---|---|
| Used by | Argon2id (passphrase → key) | XSalsa20-Poly1305 (key + text → ciphertext) |
| Size | 16 bytes | 24 bytes |
| Created | once, at vault setup (`generateSalt`) | inside every `encryptString` call |
| How many per user | **one**, forever | one per encryption: the verifier, plus every save of every doc |
| Stored in | `User.vaultSalt` | `User.vaultVerifier.nonce` and each `MarkdownDoc.nonce` |
| Changes? | never | every time a doc is re-encrypted |
| Secret? | no | no |

**Why the salt must stay fixed.** It is an input to key derivation. The key is
never stored, so each unlock re-creates it from passphrase + salt + `vaultKdf`. A
different salt would turn the same passphrase into a different key, and nothing
already encrypted could be opened. Its job is to make each user's key unique, so
two users with the same passphrase get different keys. It also stops an attacker
from using one precomputed table against every user.

**Why the nonce must keep changing.** The key never changes, so the nonce is the
only thing that keeps two encryptions apart. XSalsa20 builds its keystream from
key + nonce. Two messages sealed with the same pair share a keystream, so XOR-ing
the ciphertexts gives the XOR of the plaintexts, and the Poly1305 tag can then be
forged. A fresh random 24-byte nonce per call makes a repeat negligible however
many saves a user makes.

**Why `encryptString` returns the nonce.** The nonce is an *input* to encryption,
but the function creates it internally (`randombytes_buf(24)`), so the caller
would otherwise never know it. Decryption needs the exact same nonce:
`crypto_secretbox_open_easy(ciphertext, nonce, key)`. A different nonce gives a
different keystream, so the tag check fails and decryption throws. Returning
`{ nonce, ciphertext }` together means the caller cannot store one and lose the
other. Storing the nonce in plain sight is safe because, like the salt, it only
has to be unique, not secret. The key is the only secret.

What this looks like for one user over time:

```
setup     salt S (fixed)  → key K (fixed, memory only)
          verifier   secretbox("vault-ok", K, nonce N1)  → stored once, never rewritten
doc A     save #1    secretbox(textA,      K, nonce N2)
          save #2    secretbox(textA',     K, nonce N3)  → replaces N2 in MarkdownDoc.nonce
doc B     save #1    secretbox(textB,      K, nonce N4)
```

Each doc keeps only the nonce from its latest save, which is all decryption needs.
The verifier's nonce is the one nonce that never changes, but only because the
verifier is encrypted once and never again. The rule still holds there: one
nonce per encryption.

### 3.9 Re-encrypting on every save: why it is cheap and necessary

Every debounced auto-save of an encrypted doc re-encrypts the **whole** document
with a **new** nonce, even after a one-character edit (`persistChange` →
`encryptContent`). That sounds expensive. It isn't, and there is no safe shortcut.

#### Why it is cheap

Measured with the project's `libsodium-wrappers-sumo` in Node on the dev machine,
using the same calls as `encryptString` (random nonce → `crypto_secretbox_easy` →
base64):

| Document size | Encrypt + base64, per save |
| --- | --- |
| 10 KB (a long note) | ~0.5 ms |
| 100 KB (a very long doc) | ~1 ms |
| 1 MB (extreme) | ~9 ms |
| *For comparison:* Argon2id key derivation (`INTERACTIVE`) | ~120 ms |

The browser runs the WASM build, which should land in the same range. These
numbers were not measured in a browser.

- **The slow step is not in the save path.** Argon2id is slow and memory-hungry on
  purpose, to make passphrase guessing expensive. It runs only at setup and unlock.
  After that the key sits in `keyRef`, and a save runs only XSalsa20-Poly1305, a
  cipher built for speed.
- **The debounce limits how often it runs.** `AUTO_SAVE_DELAY = 1500` fires a save
  only after a 1.5 s pause in typing, not per keystroke. At 100 KB that is about
  1 ms of work per pause.
- **The network costs far more than the crypto.** Plaintext docs already send their
  full content on every save. Encryption adds only the base64 overhead (~33%
  larger payload) and the 16-byte tag. The HTTP round trip dwarfs the encryption.

#### Why it is necessary

- **Changing anything needs a new nonce.** Re-sealing edited text under the old
  nonce would reuse the keystream for two different plaintexts (§3.8), which
  breaks confidentiality. A new nonce gives a new keystream for the whole message,
  so every byte's ciphertext changes anyway.
- **The tag covers the whole ciphertext.** Poly1305 authenticates the entire blob,
  so you cannot patch one region and keep a valid tag. Patching would also give
  up tamper detection, which is what makes a wrong key or modified data fail
  loudly.
- **Partial updates need a different design.** Splitting a doc into chunks (each
  with its own nonce and tag), or storing encrypted diffs, would allow
  incremental saves. But it adds chunk bookkeeping, ordering and integrity across
  chunks, and leaks which parts changed. That is only worth it for very large
  documents ([§12](#12-known-limitations) item 5).

---

## 4. The runtime flows

### Baseline — the editor with no encryption

Everything in this section is layered on top of the plain editor, and plaintext
docs still follow this path unchanged.

The editor ([`app/(private)/(user)/editor/page.tsx`](<../app/(private)/(user)/editor/page.tsx>))
is tabbed: one tab per `MarkdownDoc`, a textarea on the left, a `react-markdown`
preview on the right. Two pieces of state matter:

| State | Holds |
| --- | --- |
| `docs[]` | Every doc as the server returned it, sorted by `updatedAt` desc. |
| `markdown` | The plaintext buffer bound to the textarea for the active tab. |

```
LOAD     GET /api/markdown → docs[]; open docs[0]; markdown = docs[0].content
         (no docs at all → POST a starter doc seeded with DEFAULT_MARKDOWN)

EDIT     each keystroke: markdown = value; restart a 1.5 s debounce timer
         timer fires → persistChange(value)
                       → optimistic update of docs[]
                       → PUT /api/markdown { id, title, content, encrypted: false, nonce: null }

SWITCH   flush the pending timer (await persistChange) → activateDoc(target)
NEW TAB  flush the pending timer → POST /api/markdown { title: "markdown-N", content: "" }
CLOSE    DELETE /api/markdown?id=…   (closing the last tab creates a fresh one)
```

The server scopes every write to its owner with
`findOneAndUpdate({ _id: id, user: auth.userId }, …)`; the `user` clause in the
filter *is* the authorization check. For a plaintext doc, `content` in MongoDB
is exactly what the user typed.

The vault changes three things about this path: what `persistChange` sends, what
`activateDoc` puts into `markdown`, and whether the textarea is rendered at all.

### Flow 1 — Enable vault (one-time)

Setup is only reachable from the **Encrypt** button. The dialog therefore always
leads to **two encryptions with the same key**. First comes the verifier, then the
document whose Encrypt click opened the dialog.

```
Click "Encrypt" (no vault yet) → pendingEncryptRef = true → VaultSetupDialog
User picks/generates passphrase (entered twice, zxcvbn ≥ 3, loss checkbox ticked)

setup(passphrase)                                          hooks/useVault.tsx
   │  (browser)
   ├─ generateSalt()                             ──▶ 16 random bytes
   ├─ defaultKdfParams()                         ──▶ { opsLimit, memLimit, alg }
   ├─ deriveKey(passphrase, salt, kdf)           ──▶ 32-byte key (memory)
   ├─ ENCRYPTION #1  makeVerifier(key)
   │     = encryptString("vault-ok", key)        ──▶ { nonce₁, ciphertext₁ }
   ├─ POST /api/vault  { vaultSalt, vaultKdf, vaultVerifier }   ← only these leave
   │                    (never the passphrase or key)
   │     Server: 409 if already enabled; else stores the three fields and sets
   │     vaultEnabled = true                                    → User
   └─ keyRef.current = key, isUnlocked = true   (vault left unlocked)

dialog onComplete → handleVaultReady()                     editor/page.tsx
   └─ pendingEncryptRef is set → clear it → enableEncryptionForActive()
        ├─ cancelPendingSave()   (drop any debounced plaintext save)
        ├─ ENCRYPTION #2  encryptContent(markdown)
        │     = encryptString(markdown, key)     ──▶ { nonce₂, ciphertext₂ }
        ├─ local state: encrypted = true, content = ciphertext₂, nonce = nonce₂
        └─ PUT /api/markdown { id, title, content: ciphertext₂,
                               encrypted: true, nonce: nonce₂ }  → MarkdownDoc
```

There is no separate document cipher. `encryptContent` checks that the key is in
memory and calls the same `encryptString` that seals `"vault-ok"`
([`lib/vault/crypto.ts`](../lib/vault/crypto.ts)):

1. `randombytes_buf(24)`: a fresh random nonce.
2. `from_string(plaintext)`: the text as UTF-8 bytes.
3. `crypto_secretbox_easy(bytes, nonce, key)`: XSalsa20 encryption plus a 16-byte
   Poly1305 tag, so the ciphertext is always the plaintext length + 16 bytes.
4. Both values are base64-encoded (ORIGINAL variant) and returned as
   `{ nonce, ciphertext }`.

| | #1 Verifier | #2 Document |
|---|---|---|
| Plaintext | `"vault-ok"` (fixed) | the doc's markdown |
| Key | the vault key | the same key |
| Nonce | fresh random | fresh random, different from #1 |
| Request | `POST /api/vault` | `PUT /api/markdown` |
| Stored in | `User.vaultVerifier.{nonce, ciphertext}` | `MarkdownDoc.content` + `MarkdownDoc.nonce` |
| How often | once, ever | now, and again on every auto-save ([Flow 3](#flow-3--save--read-an-encrypted-entry)) |

**Why one key is safe for all of these.** XSalsa20-Poly1305 stays safe under one
key only while no nonce repeats. Two messages sealed with the same key and nonce
leak the XOR of their plaintexts, and the Poly1305 tag can then be forged. Each
call draws a new random 24-byte nonce, which makes a repeat negligible however
many saves a user makes. That is why the verifier and every save of every doc
can share one key.

The two requests are separate and not atomic. The verifier is stored before any
document is touched. If the `PUT` fails, the vault exists but that doc stays
plaintext on the server. The local state is not rolled back, though: it already
says `encrypted: true`, so the tab shows "Encrypted" while the server still holds
plaintext. The next auto-save goes through the encrypted branch of
`persistChange` and fixes this. Until then the UI and the database disagree.

### Flow 2 — Unlock (per session)

```
Browser has (from GET /api/vault): vaultSalt, vaultKdf, vaultVerifier
User types passphrase
   ├─ deriveKey(passphrase, vaultSalt, vaultKdf) ──▶ candidate key
   ├─ verifyKey(vaultVerifier, candidate)
   │      ├─ true  → hold key in VaultProvider (memory) → isUnlocked
   │      └─ false → "Incorrect passphrase."   (server never consulted)
```

A page refresh clears the key (memory-only) → user re-enters the passphrase.
Why the verifier check is sound, and what each failure path means, is covered in
[§3.4](#34-the-verifier-how-unlock-is-checked-without-the-server).

### Flow 3 — Save / read an encrypted entry

```
SAVE (auto-save, debounced 1.5s):
   plaintext ──encryptContent()──▶ { nonce, ciphertext }
   PUT /api/markdown { id, title, content: ciphertext, encrypted: true, nonce }

READ (open/switch to an encrypted tab):
   GET returns { content: ciphertext, nonce, encrypted: true }
   if unlocked → decryptContent() → show plaintext in the editor
   if locked   → show the "locked" overlay (ciphertext never rendered)
```

> **Note on auto-save:** every save re-encrypts the whole content with a **fresh
> nonce**, so the stored ciphertext changes on each keystroke-batch. This is
> correct and required (nonces are never reused); it is not a bug.

> **Locked docs are never auto-saved.** If the active doc is encrypted and the
> vault is locked, `persistChange` returns early, so the stored ciphertext can't
> be overwritten by the empty locked buffer.

### Flow 4 — Turn encryption on or off for one doc

```
Any toggle click while GET /api/vault is in flight → ignored (button disabled)

Click "Encrypt" on a plaintext tab → handleToggleEncryption()
   ├─ vault not set up → pendingEncrypt = true → open the setup dialog   (Flow 1)
   ├─ vault locked     → pendingEncrypt = true → open the unlock dialog  (Flow 2)
   └─ unlocked         → enableEncryptionForActive()
                            cancel any pending auto-save
                            encrypt the current `markdown` buffer
                            PUT { content: ciphertext, encrypted: true, nonce }

Setup or unlock succeeds → handleVaultReady()
   ├─ active doc already encrypted → decrypt it into the editor
   └─ pendingEncrypt set            → clear it, then enableEncryptionForActive()

Click "Encrypted" on an encrypted tab → handleToggleEncryption()
   ├─ doc locked   → open the unlock dialog (Flow 2); nothing is saved.
   │                 Unlocking only decrypts the doc into the editor; click
   │                 "Encrypted" again to turn encryption off.
   └─ doc unlocked → open VaultDisableDialog
                       user must type "confirm" (exact, case-sensitive;
                       surrounding spaces ignored) → disableEncryptionForActive()
                         cancel any pending auto-save
                         PUT { content: <current markdown buffer>, encrypted: false, nonce: null }
                         (the server clears `nonce`)
```

Encryption is opt-in per doc, so a user with a vault can hold plaintext and
encrypted docs side by side. Turning encryption off writes whatever is in the
`markdown` buffer as plaintext, so it is only safe while the doc is decrypted on
screen. The toggle routes a locked doc to the unlock dialog, and
`disableEncryptionForActive()` itself refuses to run while locked, so an empty
buffer can never overwrite the ciphertext (see
[§12.1](#121-bugs-fixed-since-v1)).

---

## 5. Data model changes

### 5.1 `User` — [`models/User.ts`](../models/User.ts)

Four fields added. **All are opaque/public and safe to store in clear.**

```ts
vaultEnabled: Boolean            // has the user completed one-time setup?
vaultSalt:    String | null      // base64, 16-byte Argon2id salt
vaultKdf: {                      // stored so params can be raised later
  opsLimit: Number,
  memLimit: Number,
  alg:      Number,
}
vaultVerifier: {                 // sealed "vault-ok" for offline passphrase check
  nonce:      String,
  ciphertext: String,
}
```

Field by field:

| Field | Written | Read | Notes |
| --- | --- | --- | --- |
| `vaultEnabled` | Once, by `POST /api/vault` (→ `true`) | `GET /api/vault` → `isSetup`; `/api/analytics` (dashboard card); admin analytics (`vaultUsers` count) | Nothing ever sets it back to `false`; there is no "disable vault" endpoint. |
| `vaultSalt` | Once, at setup | Every unlock | 16 random bytes, base64. Never changes for the life of the vault; a new salt would derive a new key and orphan every encrypted doc. |
| `vaultKdf.opsLimit` | Once, at setup | Every unlock | `2` at current defaults (`OPSLIMIT_INTERACTIVE`). |
| `vaultKdf.memLimit` | Once, at setup | Every unlock | `67108864` (64 MiB) at current defaults. |
| `vaultKdf.alg` | Once, at setup | Every unlock | `2` = `ALG_ARGON2ID13`. |
| `vaultVerifier.nonce` | Once, at setup | Every unlock | 24 random bytes, base64. |
| `vaultVerifier.ciphertext` | Once, at setup | Every unlock | `"vault-ok"` (8 bytes) + 16-byte Poly1305 tag = 24 bytes, base64. See §3.4. |

Just as important is what is **not** stored: no passphrase, no hash of it, no
derived key, no recovery copy. That absence is what makes "we cannot decrypt,
and we cannot reset" true.

`GET /api/auth/me` deliberately projects the vault fields **out**;
`GET /api/vault` is the only route that serves them.

The existing bcrypt login-password hashing and every other field are **unchanged**.

#### Why these fields live on `User` and not on `MarkdownDoc`

They describe **the key**, not any document. The vault model is
*one passphrase → one key → every encrypted doc*, so the salt, KDF parameters
and verifier are facts about the user's vault. The facts about how one doc's
content was sealed already live on `MarkdownDoc`.

| Fields | Describe | How many |
| --- | --- | --- |
| `vaultEnabled`, `vaultSalt`, `vaultKdf`, `vaultVerifier` | How to derive and check the user's single key | One per user |
| `MarkdownDoc.encrypted`, `MarkdownDoc.nonce` | How this doc's content was sealed | One per doc; the nonce changes on every save |

Putting the key's fields on `MarkdownDoc` instead would break in four ways:

1. **The vault exists before any encrypted doc does.** Setup runs on the first
   click of **Encrypt**, before that doc is encrypted. A user can also have a
   vault and zero encrypted docs (§3.4).
2. **Deleting a doc would delete the vault.** If one doc held the salt and
   verifier, closing that tab would leave every other encrypted doc unreadable.
3. **Copies drift.** Copying the same salt, parameters and verifier onto every
   doc gives N copies of one fact, with nothing keeping them in sync. A partial
   write or a later parameter change could leave docs disagreeing about how to
   derive the key.
4. **A salt per doc changes the feature.** Different salts mean different keys:
   one Argon2id run (~64 MB) per doc instead of one per session, and no single
   "unlock the vault" moment. That is per-note passwords, a different feature.

**`User` versus a separate `Vault` collection.** A one-to-one collection
`Vault { user, salt, kdf, verifier }` would also be correct, and it would keep
vault material off a widely read document. Keeping the fields on `User` means
`/api/vault` needs no extra query, since `requireAuth` already loads the user on
every request. The cost is that any route returning user data must keep the
vault fields out, which is why `/api/auth/me` projects them away explicitly.

Why the KDF parameters in particular are stored per user, rather than
hardcoded, is covered in
[§3.7](#37-kdf-agility-why-the-cost-parameters-are-stored-per-user).

### 5.2 `MarkdownDoc` — [`models/MarkdownDoc.ts`](../models/MarkdownDoc.ts)

Two fields added; the existing `content` field is **reused** to hold ciphertext
when encrypted.

```ts
encrypted: Boolean        // default false
nonce:     String | null  // base64 24-byte nonce; only set when encrypted
// content: for plaintext docs = raw markdown; for encrypted docs = base64 ciphertext
```

How each field reads in the two modes:

| Field | Plaintext doc | Encrypted doc |
| --- | --- | --- |
| `user` | Owner's ObjectId | Owner's ObjectId |
| `title` | Plaintext | **Still plaintext** (see D3) |
| `content` | Raw markdown | base64 XSalsa20-Poly1305 ciphertext (plaintext length + 16-byte tag) |
| `encrypted` | `false` | `true` |
| `nonce` | `null` | base64 24-byte nonce for `content`; a fresh one on every save |
| `createdAt` / `updatedAt` | Set as usual | Set as usual |

Note the shape difference from `User`. The verifier is one **nested**
`{ nonce, ciphertext }` object (a Mongoose nested path, not a subdocument: it
has no schema or `_id` of its own), but a doc stores the same pair as **two
sibling fields**: `content` holds the ciphertext and `nonce` sits beside it. The
editor reassembles them at the call site:
`decryptContent({ nonce: doc.nonce ?? "", ciphertext: doc.content })`.

Other readers rely only on the plaintext metadata. `/api/analytics` counts
encrypted docs (`{ encrypted: true }`) and lists recent ones with
`.select("title updatedAt encrypted")`, never touching `content`.

Existing plaintext documents are unaffected: `encrypted` defaults to `false`, so
they continue down the original plaintext path with **zero migration**.

---

## 6. API reference

### 6.1 `POST /api/vault` — one-time setup

Persists the material produced in the browser at setup. **No crypto server-side.**

- **Auth:** `Authorization: Bearer <accessToken>`
- **Body:**
  ```json
  {
    "vaultSalt": "<base64>",
    "vaultKdf": { "opsLimit": 2, "memLimit": 67108864, "alg": 2 },
    "vaultVerifier": { "nonce": "<base64>", "ciphertext": "<base64>" }
  }
  ```
- **Validation:** shape only. `vaultSalt` must be a non-empty string, the three
  `vaultKdf` values numbers, and both `vaultVerifier` values strings (an empty
  string passes). The server never inspects *meaning* — it cannot understand
  these values.
- **Responses:** `201` with the stored fields · `409` if the vault is already set
  up (setup is not re-runnable — re-deriving from a new passphrase would orphan
  existing entries) · `400` invalid payload · `401` unauthorized.

### 6.2 `GET /api/vault` — status

- **Auth:** Bearer token.
- **Returns:**
  ```json
  {
    "vaultEnabled": true,
    "vaultSalt": "<base64|null>",
    "vaultKdf": { "opsLimit": 2, "memLimit": 67108864, "alg": 2 } ,
    "vaultVerifier": { "nonce": "…", "ciphertext": "…" }
  }
  ```
  Everything here is safe to expose; the browser needs it to derive and
  self-verify the key.

### 6.3 `/api/markdown` — extended (existing route)

`POST` and `PUT` now accept two optional fields; `GET` returns whole documents
(so the fields flow automatically):

```jsonc
{
  "id": "…",            // PUT only
  "title": "My note",   // always plaintext
  "content": "…",       // ciphertext when encrypted, else raw markdown
  "encrypted": true,
  "nonce": "<base64>"   // sent with every encrypted save; cleared to null when not
}
```

Server behavior: when `encrypted` is truthy it stores `nonce` (or `null` if the
client left it out — the server does not reject an encrypted save without a
nonce; the editor always sends one); when falsy it forces `nonce = null`. On
`PUT`, the encryption fields are only written when the client provides
`encrypted`, so partial saves stay backward-safe. **The route performs no
crypto** — it is pass-through storage gated by the existing JWT check.

---

## 7. Client architecture

### 7.1 `VaultProvider` — [`hooks/useVault.tsx`](../hooks/useVault.tsx)

Session-scoped React context that owns the key lifecycle.

- **Key storage:** the derived key lives in a **`useRef<Uint8Array>`**, *not* in
  React state — so it never lands in serialized state or devtools snapshots. A
  boolean `isUnlocked` flag drives re-renders instead.
- **Never persisted:** the key/passphrase are never written to `localStorage`
  (persistent, XSS-readable) or cookies (sent to server). Memory only.
- **Cleared automatically:** the provider drops the key when `useAuth()` reports
  no user (logout), and the whole provider unmounts when the browser leaves the
  user area (for example to `/login`), which discards the key with it. On
  `lock()` the key buffer is zeroed (`fill(0)`) before the reference is released.
  Nothing in the UI calls `lock()` yet, so in practice the key lives until
  logout, leaving the user area, or a page refresh.
- **Mounted at:** [`app/(private)/(user)/layout.tsx`](<../app/(private)/(user)/layout.tsx>)
  so the unlocked key survives navigation between the editor and other user pages
  within a session.

**Exposed API:**

| Member | Description |
| --- | --- |
| `isSetup` | Has the user completed setup (`vaultEnabled`)? |
| `isUnlocked` | Is the key currently in memory? |
| `isLoading` | Still fetching status / auth loading. |
| `setup(passphrase)` | Derive key, seal verifier, `POST /api/vault`, leave unlocked. |
| `unlock(passphrase)` | Re-derive, verify against verifier; `true`/`false`. |
| `lock()` | Zero + drop the key. |
| `encryptContent(plaintext)` | → `{ nonce, ciphertext }`; throws if locked. |
| `decryptContent(blob)` | → plaintext; throws if locked. |

### 7.2 Strength gate — [`lib/vault/strength.ts`](../lib/vault/strength.ts)

Lazy wrapper around **zxcvbn-ts v4** (`ZxcvbnFactory(...).check(pw)`). The library
and its dictionary are **dynamically imported** on first use to keep them out of
the initial editor bundle. `MIN_VAULT_SCORE = 3` (out of 0–4); weaker passphrases
are rejected at creation because there is no reset.

It loads `@zxcvbn-ts/language-common` (shared dictionary and keyboard-adjacency
graphs) and `@zxcvbn-ts/language-en` (English dictionary and feedback
translations). Without `language-en`, the feedback comes back as raw i18n keys
such as `topTen`, and the setup dialog would show those to the user.

This gate is one of the two bounds on offline guessing against the verifier
(§3.4); the other is Argon2id's per-guess cost.

### 7.3 UI components

| Component | File | Responsibility |
| --- | --- | --- |
| `VaultSetupDialog` | `editor/_components/vault-setup-dialog.tsx` | One-time setup: choose/generate passphrase, confirm twice, live strength meter, the "no reset / permanent loss" warning + explicit acknowledgement checkbox, copy/generate buttons. |
| `VaultUnlockDialog` | `editor/_components/vault-unlock-dialog.tsx` | Enter passphrase → `unlock()`; "Incorrect passphrase" on failure; Enter-to-submit. |
| `VaultDisableDialog` | `editor/_components/vault-disable-dialog.tsx` | Confirms turning encryption off: warns the doc will be stored as plaintext; the button stays disabled until the user types `confirm` (exact, case-sensitive). Enter submits; the dialog can't be dismissed while the save is in flight. |
| Editor integration | `editor/page.tsx` | Per-tab encrypt toggle, encrypt-on-save, decrypt-on-load, locked overlay, encrypted tab indicator (lock icon). |

### 7.4 Editor state handling (the tricky part)

The editor keeps `markdown` = the **plaintext currently shown** for the active
tab, while `docs[i].content` holds **whatever the server returned** (ciphertext for
encrypted docs). Key handlers:

- `activateDoc(doc)` — switching in: plaintext → show directly; encrypted +
  unlocked → decrypt → show; encrypted + locked → show overlay, never render
  ciphertext.
- `persistChange(content, title?)` — auto-save: encrypted docs are encrypted first
  (fresh nonce) then `PUT`; **guarded** so a locked doc is never clobbered with an
  empty buffer.
- `handleToggleEncryption()` — ignored while vault status is loading. Enabling
  requires an unlocked vault; if not set up → open setup; if locked → open unlock;
  a **pending-encrypt ref** re-runs the encrypt once the vault becomes available.
  Disabling a locked doc opens unlock; disabling an unlocked one opens the
  type-`confirm` dialog.
- `cancelPendingSave()` — both toggle directions clear the debounce timer first.
  A pending `persistChange` closure holds the pre-toggle `docs` and would
  otherwise overwrite the toggle's write; `markdown` already has the latest text,
  so dropping it loses nothing.
- `handleVaultReady()` — after setup/unlock: decrypt the active doc directly (the
  key is set synchronously by `unlock()`), then run any deferred encrypt.

---

## 8. File-by-file change log

### New files

| File | What / why |
| --- | --- |
| `lib/vault/crypto.ts` | The single client-only crypto module. Chosen so all libsodium usage is in one auditable place and can never be imported server-side. |
| `lib/vault/strength.ts` | Lazy zxcvbn wrapper for the passphrase strength gate. Separate file to keep zxcvbn dynamically imported and out of the main bundle. |
| `hooks/useVault.tsx` | `VaultProvider`/`useVault` — session key lifecycle in memory. Separate from `useAuth` because encryption and authentication are orthogonal concerns. |
| `app/api/vault/route.ts` | Thin pass-through for vault status (GET) and one-time setup (POST). No crypto. |
| `app/(private)/(user)/editor/_components/vault-setup-dialog.tsx` | Setup UX with strength gate + unavoidable warning. |
| `app/(private)/(user)/editor/_components/vault-unlock-dialog.tsx` | Unlock UX; client-side verifier check. |
| `app/(private)/(user)/editor/_components/vault-disable-dialog.tsx` | Type-`confirm` gate before a doc is re-saved as plaintext. |
| `docs/ENCRYPTED_VAULT.md` | This document. |

### Modified files

| File | Change | Why |
| --- | --- | --- |
| `models/User.ts` | + `vaultEnabled`, `vaultSalt`, `vaultKdf`, `vaultVerifier` | Store the public material needed to re-derive & self-verify the key. |
| `models/MarkdownDoc.ts` | + `encrypted`, `nonce` (reuse `content` for ciphertext) | Per-doc encryption without a separate collection (see §10). |
| `app/api/markdown/route.ts` | `POST`/`PUT` accept + persist `encrypted`, `nonce` | Let the editor round-trip encrypted blobs; still no server crypto. |
| `app/(private)/(user)/editor/page.tsx` | Full encryption integration (toggle, encrypt/decrypt, overlay, indicators, dialogs) | The editor is the feature's home. |
| `app/(private)/(user)/layout.tsx` | Wrap children in `VaultProvider`; mount `<Toaster />` | Key must persist across the user area; toasts for vault feedback. |
| `package.json` / lockfile | + dependencies (see §9) | libsodium + zxcvbn. |

---

## 9. Dependencies added

| Package | Type | Purpose |
| --- | --- | --- |
| `libsodium-wrappers-sumo` | dep | Argon2id + secretbox (the `-sumo` build includes Argon2id). WASM; dynamically imported. |
| `@zxcvbn-ts/core` | dep | Passphrase strength scoring (v4 API). |
| `@zxcvbn-ts/language-common` | dep | Dictionary + adjacency graphs for zxcvbn. |
| `@zxcvbn-ts/language-en` | dep | English dictionary + feedback translations for zxcvbn. |
| `@types/libsodium-wrappers-sumo` | dev | TypeScript types. |

Both libraries are **lazy/dynamically imported** inside client code so they never
enter a server bundle and don't bloat the initial editor load.

---

## 10. Design decisions & rationale

### D1 — Extend `MarkdownDoc` instead of a new collection *(chosen)*

The original architecture proposed a separate encrypted-entries collection. The
editor, however, is entirely tab/doc-centric around `MarkdownDoc`, and the feature
is a *per-tab toggle inside that editor*. A separate collection would fork the
editor into two parallel UIs for more code and weaker UX.

**Decision:** add `encrypted` + `nonce` to `MarkdownDoc` and reuse `content` for
ciphertext. The server still only sees `{ nonce, ciphertext }` for encrypted docs —
the zero-knowledge property is identical. **Trade-off:** plaintext and encrypted
docs share a collection (fine; distinguished by the `encrypted` flag).

### D2 — Argon2id `INTERACTIVE` cost *(chosen)*

`MODERATE` (~256 MB) is stronger against offline cracking but can be sluggish in
WASM on low-end devices (~1 s+). `INTERACTIVE` (~64 MB, ~142 ms measured) keeps
unlock snappy while remaining memory-hard.

**Decision:** ship `INTERACTIVE`, but **store the KDF params** on the user so the
cost can be raised later without breaking existing vaults (see §3.7).

### D3 — Titles stay plaintext

The tab bar renders titles before the vault is unlocked; encrypting titles would
break the tab list and server-side listing/search. **Decision:** titles are
plaintext — a documented metadata leak (see §2.1) in exchange for usability.

### D4 — `secretbox` (XSalsa20-Poly1305) as the cipher

The architecture mentioned "XChaCha20-Poly1305 via libsodium's secretbox"; those
are slightly different primitives (libsodium's `secretbox` is XSalsa20-Poly1305).
Both are vetted authenticated ciphers with 24-byte nonces and no reuse risk with
random nonces. **Decision:** use `crypto_secretbox_easy` as named. Switching to the
`crypto_aead_xchacha20poly1305_ietf` API later is a small, localized change.

### D5 — Key in memory only (no `localStorage`/`sessionStorage`)

`localStorage` is persistent and readable by any XSS; cookies are transmitted to
the server. **Decision:** hold the key in `VaultProvider` memory only; a refresh
clears it by design. `sessionStorage` was considered and rejected for v1 (widens
XSS exposure) — it could be an explicit opt-in later.

---

## 11. Verification performed

### At v1

| Check | Result |
| --- | --- |
| **Crypto round-trip** (one-off Node script mirroring `crypto.ts`; not committed to the repo) | **9/9 pass** — verifier decrypts with correct key; wrong passphrase fails loudly; tampered ciphertext rejected; content round-trips; fresh nonce per save; both encryptions decrypt to same plaintext. |
| Argon2id INTERACTIVE derive time | ~142 ms (re-measured in Node in December 2026: ~139 ms) |
| `tsc --noEmit` (whole project) | Clean |
| Server-boundary grep | No API route, model or server-side lib imports the crypto module or provider; the only references are comments |

The edge guard is now `proxy.ts` (Next.js 16's name for middleware). It covers
every private page, `/editor` included, and only checks that the refresh-token
cookie exists. Its matcher contains no `/api` paths, so it never runs on the
vault routes and does no crypto.

### With the PR #2 toggle fixes (live browser test)

Run on a local dev server, signed in as a seeded test account. What the server
stored was read from the `PUT /api/markdown` responses in the browser's network
log:

| Check | Result |
| --- | --- |
| Setup from **Encrypt** | Vault created; the doc switched to **Encrypted** and was saved with one `PUT`. |
| Type, then **Encrypt** within 1.5 s ([§12.1](#121-bugs-fixed-since-v1) bug 2) | Exactly one `PUT`; the stored doc held base64 ciphertext, a `nonce` and `encrypted: true`, with no plaintext. No stray plaintext save followed. |
| Refresh, then **Encrypted** on the locked doc (bug 1) | Unlock dialog opened; no `PUT` sent. After unlock the content decrypted intact. |
| Turn-off dialog (item 4) | Button disabled for `confir`, enabled for `confirm`; confirming stored the full plaintext with `nonce: null`; **Cancel** sent nothing. |
| `tsc --noEmit`, ESLint on the changed files | Clean (two older `exhaustive-deps` warnings in `page.tsx` remain). |

### Not yet verified (the gap)

- **The loading guard** (bug 3) was checked in code only. `GET /api/vault`
  answers too fast locally to click during it.
- **No automated tests.** The crypto round-trip script and the browser checks
  above were one-off runs; nothing in the repo re-runs them.

---

## 12. Known limitations

1. **No passphrase change/rotation.** Because the content key is derived directly
   from the passphrase, changing it would require re-encrypting every entry
   client-side. Not implemented in v1. (See §13.1.)
2. **Metadata leakage.** Titles, existence, timestamps, ownership, approximate
   length remain visible (see §2.1).
3. **XSS while unlocked** can reach the in-memory key / plaintext. E2EE does not
   remove this; app-level XSS hygiene remains critical.
4. **No cross-document atomicity.** Toggling encryption operates on one document at
   a time. There is no bulk/transactional operation across many docs (relevant
   mainly to future rotation).
5. **Full-content re-encryption per save.** Each auto-save re-encrypts the entire
   content (correct, but O(size) per keystroke-batch). Fine for notes (about 1 ms
   for 100 KB); not tuned for very large documents. See
   [§3.9](#39-re-encrypting-on-every-save-why-it-is-cheap-and-necessary).
6. **Refresh = re-unlock.** By design; there is no "remember unlock" option yet.
7. **No manual lock.** `lock()` exists in `VaultProvider` but no UI calls it, and
   there is no idle auto-lock. The key stays in memory until logout or refresh.
8. **Unlock attempts are unmetered.** There is no server to rate-limit, and the
   client adds no backoff. Argon2id's cost is the only brake (see §3.4).

### 12.1 Bugs fixed since v1

All in `app/(private)/(user)/editor/page.tsx`.

1. **Clicking "Encrypted" while the doc was locked wiped it.** The toggle stayed
   clickable behind the locked overlay and called `disableEncryptionForActive()`,
   which saved the `markdown` buffer — `""` while locked — as plaintext, replacing
   the ciphertext. *Fix:* the toggle now opens the unlock dialog for a locked doc,
   and `disableEncryptionForActive()` returns early while `activeLocked` or
   `!isUnlocked`.
2. **A pending auto-save could silently undo "Encrypt".** Typing and then
   clicking **Encrypt** within 1.5 s let the still-pending timer fire a
   `persistChange` that had captured the old `docs` (doc still
   `encrypted: false`) and `PUT` the plaintext over the ciphertext. *Fix:* both
   toggle directions call `cancelPendingSave()` before writing.
3. **The editor didn't wait for vault status.** Before `GET /api/vault` resolved,
   `isSetup` read `false`, so a fast **Encrypt** click opened the setup dialog
   for an existing vault and ended in a `409`. *Fix:* the toggle is disabled
   while `useVault().isLoading`, and the handler returns early.
4. **No confirmation before turning encryption off.** *Fix:* the new
   `VaultDisableDialog` requires typing `confirm` first.

---

## 13. Future work

### 13.1 Passphrase change / rotation

Let a user swap their vault passphrase while keeping access to existing content.
Two approaches:

**(a) Client-side bulk re-encryption** — while unlocked, derive a new key (new
salt), then for every encrypted doc: decrypt (old key) → re-encrypt (new key,
fresh nonce) → save; re-seal the verifier; commit. Needs care for atomicity: a
tab close / network drop mid-migration can leave docs split across two keys.
Mitigate with a resumable batch job and an "accept old-or-new key during
migration" transition window.

**(b) Wrapped-master-key (recommended long-term)** — the industry pattern
(1Password/Bitwarden):

```
random master key (DEK)  ──encrypts──▶ all content   (never changes)
passphrase ──Argon2id──▶ wrapping key (KEK) ──encrypts──▶ the DEK (one small blob)
```

Changing the passphrase then only **re-wraps the DEK** (O(1)), never the content.
This also cleanly enables multi-device and recovery keys. It is a larger refactor
(introduce a DEK, store the wrapped DEK, migrate existing vaults) but removes the
rotation pain permanently.

### 13.2 Encrypted titles

Encrypt titles too (stronger metadata protection). Requires decrypting titles
client-side to render the tab bar and a fallback label while locked (e.g.
"🔒 Encrypted note"), plus rethinking any server-side listing/search.

### 13.3 Recovery options

- Explicit **recovery key** at setup (the generated passphrase already serves as
  one; make it a first-class, separately-stored artifact).
- Optional **Shamir split** / printable recovery sheet.

### 13.4 KDF hardening & agility

- Offer/raise to `MODERATE` for high-sensitivity users. *New* vaults can pick up
  new parameters today (§3.7). Moving an *existing* vault onto them is **not** a
  matter of re-deriving and re-sealing the verifier: new parameters produce a
  new key, so every encrypted doc must be re-encrypted too, which is the same
  work as passphrase rotation (§13.1(a)). With the wrapped-master-key design
  (§13.1(b)) it shrinks to re-wrapping one blob, and could then run
  automatically on unlock.
- Feed `userInputs` (email/username) into zxcvbn to penalize personal-info
  passphrases.

### 13.5 Session UX

- **Auto-lock on idle** / on tab-hidden timeout.
- Optional **"stay unlocked" via `sessionStorage`** as an explicit, warned opt-in.
- A visible **lock/unlock button** and vault status indicator in the header.

### 13.6 Broader

- **Client-side encrypted search** (local decrypted index; never sent to server).
- **Encrypted export/import** (portable backup of the vault).
- **Sharing** an encrypted note (requires per-recipient key wrapping — depends on
  13.1(b)).
- **Rate-limiting / audit logging** on vault endpoints.
- A dedicated **Settings → Security** panel to set up, change, or disable the vault
  outside the editor.

---

## 14. How to use / operate

### For a user

1. In the editor, click **Encrypt** on any tab.
2. **First time:** the setup dialog appears — choose a strong multi-word
   passphrase *or* click **Generate a strong passphrase**, confirm it, tick the
   acknowledgement, and create the vault. **Store the passphrase safely — it cannot
   be reset.**
3. The document is now encrypted (lock icon on the tab). Editing auto-saves
   encrypted.
4. **After a refresh / new session:** opening an encrypted doc shows a locked
   overlay — click **Unlock vault**, enter the passphrase, and it decrypts.
5. To turn encryption off for a doc, click **Encrypted**, type `confirm`, and
   confirm → it is re-saved as plaintext. If the doc is locked, you are asked
   to unlock it first.

### For a developer

- **Never** import `lib/vault/crypto.ts`, `lib/vault/strength.ts`, or
  `hooks/useVault.tsx` from a Server Component, API route, or middleware. They are
  browser-only; doing so would break the zero-knowledge guarantee (and likely the
  build).
- API routes for the vault must stay **pass-through**: authenticate the JWT, then
  read/write opaque fields. No crypto server-side, ever.
- If you add fields to encrypted docs, decide explicitly whether each is
  plaintext metadata or must be encrypted client-side (default to encrypting
  anything sensitive).
- After touching `crypto.ts`, re-check the crypto with a round-trip test
  covering the cases listed in §11. The original script was not committed, so
  this means writing one; adding it to the repo would close part of the §11 gap.

---

*Last updated after the PR #2 toggle fixes were merged into `main`.*
