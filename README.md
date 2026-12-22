<div align="center">

# LEMMA

**Personal Agentic Learning**

*Knowledge, built one insight at a time.*

A self-hosted, e-ink-first learning environment that turns reading, conversation and practice into lasting intellectual capital.

[![Platform CI](https://github.com/rawmnr/lemma/actions/workflows/platform.yml/badge.svg?branch=main)](https://github.com/rawmnr/lemma/actions/workflows/platform.yml)
[![Android CI](https://github.com/rawmnr/lemma/actions/workflows/android.yml/badge.svg?branch=main)](https://github.com/rawmnr/lemma/actions/workflows/android.yml)
![Status: pre-alpha](https://img.shields.io/badge/status-pre--alpha-orange)
![Self-hosted](https://img.shields.io/badge/deployment-self--hosted-333333)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)
![Android](https://img.shields.io/badge/Android-Kotlin-7F52FF?logo=kotlin&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-18-4169E1?logo=postgresql&logoColor=white)

[Vision](#why-lemma) · [Learning model](#the-learning-model) · [Architecture](#architecture) · [Quick start](#quick-start) · [Roadmap](#development-status) · [Documentation](#documentation)

</div>

> **Pre-alpha — active development.** The reader and agent runtime are implemented, and the P2 personal learning foundations are now in `main`. Some interactions have been exercised on a physical BOOX Go 10.3, but real-model qualification, manual pen validation and the complete learning-core UX are still outstanding. This is a source-build project, not a supported device release.

## Why LEMMA?

Most AI learning happens in isolated chat threads. An excellent explanation disappears into a transcript; the next conversation starts from scratch. A generic tutor knows neither the learner's intellectual background nor what they have actually understood.

LEMMA is designed around the opposite idea: **the durable asset is your knowledge, not the conversation or the model.** A personal agent should understand your background, help you explore unfamiliar subjects, produce material at the right level, and build an inspectable map of your skills over time.

It combines three complementary learning experiences:

- **Read** — generate private scientific lessons, import documents, read paginated content with mathematical notation, and ask questions in context.
- **Discuss** — pursue an explanation or a Socratic dialogue, with persistent conversations rather than disposable chat sessions.
- **Practice** — solve problems, explain concepts, make connections and demonstrate understanding through observable work.

The intended experience is an intellectual notebook and atlas, not an AI chat dashboard or a compulsory course. Read and document-anchored discussion exist today; global tutoring, structured practice and the full atlas experience belong to the developing P2 learning core.

<div align="center">
  <img src="docs/screenshots/p1-1b-reader-first-page.png" alt="LEMMA scientific reader showing a generated lesson" width="65%">
  <p><em>Existing scientific reader — paginated lesson rendering.</em></p>
  <img src="docs/screenshots/boox-qualification/boox-qual-page4.png" alt="Scientific lesson on the BOOX reader" width="30%">
  <img src="docs/screenshots/boox-qualification/boox-qual-conversation.png" alt="Persistent contextual tutor conversation on BOOX" width="30%">
  <p><em>Reader and contextual conversation from the physical-device qualification records; not mockups of the future P2 interface.</em></p>
</div>

## Design principles

| Principle | What it means in LEMMA |
| --- | --- |
| **E-ink and pen first** | Stable pagination, high contrast, minimal redraw, native pen input and explicit submission of handwriting or voice. The web client remains useful on a conventional screen. |
| **Curiosity first** | Learn toward a goal or explore freely. No mandatory quizzes, streaks, fixed curriculum or prerequisite gates. |
| **Evidence over consumption** | Finishing a lesson is not proof of mastery. Distinguish inferred, declared and demonstrated knowledge. |
| **Progressive cartography** | Map broadly, deepen selectively, reuse knowledge across disciplines. Do not invent a complete curriculum before it is useful. |
| **Personal, not model-bound** | The learner owns their intellectual workspace and chooses the configured model provider. |
| **Native agent harness first** | Reuse Pi/Pi Durable sessions, tool calling, checkpoints and lifecycle; avoid a second agent framework or bespoke context engine. |
| **Deterministic boundaries** | Let models interpret meaning; let typed services enforce ownership, source admission, graph integrity and mastery policy. |
| **Self-hosted by design** | Run the application and its storage on your own infrastructure. No mandatory external learning service; inference can use a configured remote or compatible self-hosted model. |

## The learning model

### A personal knowledge atlas

The P2 design treats knowledge as a private graph shared across the learner's domains, not as a collection of isolated courses.

- **Domains** organize the workspace into disciplines and subdisciplines.
- **Concepts** describe knowledge objects that can be shared across domains.
- **Skills** are observable capabilities with a success criterion and a foundational, intermediate or advanced depth.
- **Prerequisites and associations** express useful relationships; they inform exploration without imposing a fixed sequence or automatically transferring mastery.
- **Goals** will define optional, bounded sets of target skills. They are part of the P2 design, not yet implemented.

For example, a learner who knows Fourier transforms should not have to relearn them when studying optics. But being able to explain a Fourier transform does not automatically prove that they can derive a diffraction-limited point spread function.

The graph and its owner-scoped services are already implemented. The learner-facing Atlas and goal orchestration are still planned.

### Mastery with provenance

A skill has a current estimate, separate from its intrinsic difficulty:

| Mastery | Meaning |
| --- | --- |
| Unknown | Insufficient information, not a failure. |
| Not acquired | Credible indication that the learner cannot currently exercise the skill. |
| Partial | Some understanding or application, not independently complete. |
| Acquired | Estimated or demonstrated ability to exercise the stated capability independently. |

Each estimate can carry **inferred**, **declared** or **demonstrated** provenance. An engineering background may support an inference; a learner's correction is a declaration; an independent explanation or successful problem solution can provide demonstrated evidence. Reading completion, agreement and AI-generated answers cannot establish demonstrated mastery.

The implemented P2.0-B engine maintains an append-only observation ledger and a deterministic, reconstructible mastery projection in PostgreSQL. There is no numeric confidence score or automatic mastery propagation. Semantic grading and automated evidence collection are subsequent integrations, not current product capabilities.

### Personal memory and one logical agent

LEMMA separates qualitative personal context from structured knowledge and conversation history:

| Component | Responsibility |
| --- | --- |
| `USER.md` | Learner background, interests, preferences and habits. |
| `SOUL.md` | Learner-controlled teaching style, tone and pedagogical preferences. |
| Task skills and invariant instructions | Application-owned pedagogical rules and task behavior; not overridden by learner content. |
| PostgreSQL | Authoritative knowledge graph, mastery/evidence, memory revisions, documents and application run state. |
| Pi Durable | Native conversation continuity, tool results and execution checkpoints. |

The personal Markdown documents are versioned in PostgreSQL, not exposed as arbitrary writable files. P2.0-D1 binds their exact revisions when a personalized run is admitted and reconciles the native Pi instructions on execution/recovery.

The target is one logical agent that can inspect its learner's entire intellectual workspace using bounded, owner-scoped tools. The twelve transport-independent read handlers have landed in P2.0-D2-A; native registration of these tools, agent-driven mutations, reflection and conversational onboarding are still ahead. No unrestricted SQL, shell, filesystem or cross-account access is intended.

## Architecture

```mermaid
flowchart TD
    WEB["Web client · React / Vite"]
    ANDROID["Android reader · Kotlin / WebView"]
    NATIVE["Native ink and audio"]
    API["Hono API · Better Auth"]
    DB[("PostgreSQL · domain state and pg-boss")]
    WORKER["Durable worker"]
    PI["Pi / Pi Durable"]
    SQLITE[("Native SQLite checkpoints")]
    PROVIDER["Configured model provider"]

    NATIVE <--> ANDROID
    WEB -->|HTTPS / REST| API
    ANDROID -->|Same-origin HTTPS| API
    API --> DB
    DB <-->|Job dispatch and fenced results| WORKER
    WORKER --> PI
    PI <--> SQLITE
    PI -->|Bounded inference| PROVIDER
```

The app, worker and one-shot migrations use a shared application image. PostgreSQL is the source of truth for domain state, while pg-boss handles durable dispatch and the Pi runtime owns native conversation checkpoints. Pi Durable's SQLite files live in a separate persistent volume. An interrupted provider request can be repeated; fenced publication prevents duplicate application-level results rather than promising exactly-once external inference.

The Android reader is a same-origin WebView shell with typed, origin-restricted native ink/audio channels. It supports account/origin-scoped local storage. The standalone Hardware Lab is a separate qualification application. Native-authoritative remote ink sync is experimental and **off by default**.

### Technology stack

| Layer | Technology |
| --- | --- |
| Web | React, TypeScript, Vite, KaTeX, service worker |
| Android | Kotlin, Android WebView, optional ONYX SDK |
| API and contracts | Node.js, Hono, Zod, shared TypeScript contracts |
| Authentication | Better Auth |
| Persistence | PostgreSQL 18.6, Drizzle, row-level security; native SQLite where appropriate |
| Agent execution | Pi AI / Pi Durable (pinned), pg-boss |
| Deployment | Docker Compose, optional HTTPS reverse proxy or Tailscale Serve |
| Verification | Vitest, real PostgreSQL integration tests, Playwright, Android JVM/build checks, physical-device qualification |

### Security and data ownership

- Account-scoped data and PostgreSQL ownership constraints / forced row-level security on private domain tables.
- Separate database roles for provisioning, migrations, runtime and job ownership; the API does not receive database superuser credentials.
- Encrypted provider credentials, file-mounted secrets, explicit model capability routing, bounded requests and no implicit remote-provider fallback.
- Server-side authorization, transactional mutation checks, replay protection and fenced finalization. Prompts are not permission boundaries.
- The Compose app is bound to loopback; PostgreSQL is internal. Use a properly configured HTTPS proxy or private network for remote clients.

Self-hosting controls application storage, but does not mean inference is automatically local: a configured remote provider receives the context required for its task. Review your provider's data policy before sending private learning material.

## Quick start

### 1. Deploy the server and web app

Requirements: Git, Docker Engine/Desktop with Compose v2, and OpenSSL for the example below. A Linux host, VM or homelab is suitable. The following Bash commands build from source; there is no assumption of a published container image.

```sh
git clone https://github.com/rawmnr/lemma.git
cd lemma
cp .env.example .env
```

For a **local smoke test**, edit the two origin settings in `.env`:

```dotenv
LEMMA_BASE_URL=http://127.0.0.1:3000
LEMMA_TRUSTED_ORIGINS=http://127.0.0.1:3000
```

For remote use, set both to your real HTTPS origin instead and follow the [deployment guide](deploy/README.md) for trusted-proxy configuration. The Android reader requires a configured HTTPS origin.

On a **fresh installation only**, create the independent secret files referenced by `.env`. Do not rerun this block against an existing installation or rotate keys this way.

```sh
(
  set -eu
  umask 077
  mkdir -p deploy/secrets
  test -z "$(ls -A deploy/secrets)" || {
    echo "Secret directory is not empty; refusing to overwrite." >&2
    exit 1
  }

  openssl rand -hex 32 > deploy/secrets/postgres_bootstrap_password
  for role in migrator app pgboss; do
    password="$(openssl rand -hex 32)"
    printf '%s' "$password" > "deploy/secrets/lemma_${role}_password"
    printf 'postgresql://lemma_%s:%s@postgres:5432/lemma' "$role" "$password" \
      > "deploy/secrets/lemma_${role}_database_url"
  done
  openssl rand -hex 32 > deploy/secrets/better_auth_secret
  openssl rand -base64 32 > deploy/secrets/provider_master_key
  openssl rand -hex 24 > deploy/secrets/first_admin_password
)
```

Keep these files protected and back them up separately. Do not commit them or paste credentials into shell arguments. On Linux, Compose file-backed secrets retain host filesystem permissions: the application image runs as the non-root `node` user. The example assumes a compatible host UID (normally 1000 with a standard Docker setup). If your deployment uses a different UID or user-namespace mapping, grant only the mapped service identities read access to their mounted secret files before starting Compose; do not make secrets world-readable. On Windows, use the [PowerShell/local development instructions](deploy/README.md#local-development-on-windows) and restrict file access using OS permissions.

Start the application and bootstrap the first administrator:

```sh
docker compose --env-file .env -f deploy/compose.yaml up --build -d
docker compose --env-file .env -f deploy/compose.yaml ps
docker compose --env-file .env -f deploy/compose.yaml --profile setup run --rm lemma-bootstrap create-admin --email=admin@example.org --name="Instance administrator" --password-file=/run/secrets/first_admin_password
```

Compose provisions roles and applies both domain and job migrations before the runtime becomes ready. Open [http://127.0.0.1:3000](http://127.0.0.1:3000) for the local setup, or your configured HTTPS URL, and sign in with the first-admin password stored in its protected file. There is no public registration/bootstrap endpoint.

### 2. Configure a model

1. Open **Admin → Providers** and add your provider connection.
2. Register a compatible model under **Admin → Models**.
3. Bind the model to **General reasoning** under **Admin → Routing**; configure additional supported capabilities (vision or speech-to-text) where needed.
4. Provision a learner account and try generating a lesson or asking a question in the reader.

For a self-hosted inference server, select **OpenAI-compatible**. Private/LAN endpoints require explicit private-network approval. Use a server-reachable base URL, not a loopback address belonging to a different machine/container. Provider compatibility and real inference remain qualification gates.

### 3. Build the Android reader (optional)

Requirements: JDK 17, Android SDK 35 / build-tools 35.0.0, and ADB platform tools. From the repository root:

```sh
bash apps/android/gradlew -p apps/android :reader:assembleDebug
adb install -r apps/android/reader/build/outputs/apk/debug/reader-debug.apk
```

Open LEMMA on the device, configure your trusted HTTPS server URL and sign in. The baseline uses Android APIs. An optional ONYX-specific variant exists for native e-ink/pen integration; see the [Android build guide](apps/android/README.md). **Do not redistribute the ONYX APK**; its licensing/redistribution gate remains unresolved.

### 4. Operate and back up

```sh
docker compose --env-file .env -f deploy/compose.yaml logs -f lemma-app lemma-worker
```

Check `/api/health/ready` and Compose service health before using the instance. For remote access, upgrades, role isolation and PostgreSQL backup/restore, follow the [deployment guide](deploy/README.md).

**A PostgreSQL dump alone is not a full agent-state backup.** Preserve the matching `pi_durable_data` volume (including SQLite WAL files) with the worker stopped, and retain the protected encryption/authentication keys and database credentials separately. Keep the two stores consistent at the backup boundary. See [ADR 0006](docs/adr/0006-pi-durable-diagnostic-runtime.md#storage-contract).

## Development

The monorepo pins Node.js **24.23.0** for CI and pnpm **12.26.0**.

```sh
corepack enable
corepack prepare pnpm@12.26.0 --activate
pnpm install --frozen-lockfile
pnpm check:eol
pnpm format:check
pnpm lint
pnpm typecheck
pnpm test:unit
```

For host-side development, configure PostgreSQL and the required environment/secret files as described in [deploy/README.md](deploy/README.md). Apply the migrations, then start the app and worker:

```sh
pnpm db:migrate
pnpm db:migrate:jobs
pnpm dev
# In another terminal with the same environment:
pnpm dev:worker
```

`pnpm test` requires a dedicated, disposable PostgreSQL test database via `TEST_DATABASE_URL`; integration tests must not silently skip. Never point it at your learning database.

For server integration tests on local Docker (including Windows Git Bash), wait for PostgreSQL TCP readiness before starting. Docker can publish the port before PostgreSQL accepts connections. Use one Vitest worker to avoid local resource contention without changing test deadlines. In Git Bash, `pnpm` may resolve to the Unix-incompatible Corepack shim; the shell function below invokes `corepack.cmd` instead.

```bash
pnpm() {
  case "$(uname -s)" in
    Windows_NT|MINGW*|MSYS*|CYGWIN*) corepack.cmd pnpm "$@" ;;
    *) command pnpm "$@" ;;
  esac
}
docker run --detach --rm --name lemma-test-pg \
  -e POSTGRES_PASSWORD=test-only-password -p 127.0.0.1:5433:5432 \
  postgres:18.6-bookworm &&
  timeout 60 sh -c 'until docker exec lemma-test-pg pg_isready -h 127.0.0.1 -U postgres -d postgres; do sleep 1; done' &&
  pnpm --filter @lemma/contracts build &&
  TEST_DATABASE_URL=postgres://postgres:test-only-password@127.0.0.1:5433/postgres \
    pnpm --filter @lemma/server test -- \
      src/memory/memory.integration.test.ts \
      src/memory/personal-context.integration.test.ts \
      src/ask/agent-conversation-read.integration.test.ts \
      src/db/integration.test.ts \
      src/documents/agent-document-read.integration.test.ts \
      src/graph/graph-f2a.integration.test.ts \
      src/graph/graph.scale.integration.test.ts \
      src/ink/ink.integration.test.ts \
      --maxWorkers=1
```

Run `docker stop lemma-test-pg` when finished. To run just one file, replace the listed paths with that file’s path relative to `apps/server`.

`pnpm test:e2e` exercises the deployed browser workflow using the Compose test override and deterministic fake provider; see the [Platform CI workflow](.github/workflows/platform.yml) for the reproducible setup. CI also checks a clean-database restore. The [Android CI workflow](.github/workflows/android.yml) builds and tests both variants on relevant changes.

### Repository layout

```text
apps/
  android/      Native reader shell and separate Hardware Lab
  server/       API, domain services, database and durable agent worker
  web/          React learning workspace and scientific reader
packages/
  contracts/    Shared typed API contracts and validation
deploy/         Compose, provisioning and deployment instructions
docs/           Product specifications, ADRs and qualification records
skills/         Task-specific pedagogical instructions
tests/          Shared fixtures and test support
.github/        CI workflows
```

## Development status

**Baseline:** P2.0-D2-A merged into `main` (December 12, 2026). Merged implementation does not imply full product, real-provider or hardware qualification.

| Area | Status |
| --- | --- |
| P0 — Hardware Lab | Software ready; physical qualification remains conditional. |
| P1.0 — Self-hosted foundation | Integrated; accounts, providers, model routing, durable jobs and database isolation. |
| P1.1 — Agentic reader | Integrated; lesson generation, draft/publication, private library, scientific pagination and Android shell. |
| P1.2 — Contextual interaction | Integrated; persistent Ask, native ink and multimodal attachment pipeline. Manual physical-pen and real-vision gates remain. |
| P1.2-D1 — Remote ink sync | Integrated but experimental, disabled by default; activation blockers remain. |
| P1.3 — Dictation | Integrated; native audio pipeline exercised on BOOX, real speech recognition pending. |
| P2.0-A — Personal knowledge graph | Merged ([#26](https://github.com/rawmnr/lemma/pull/26)). |
| P2.0-B — Evidence and mastery | Merged ([#27](https://github.com/rawmnr/lemma/pull/27)). |
| P2.0-C — Personal memory | Merged ([#28](https://github.com/rawmnr/lemma/pull/28)). |
| P2.0-D1 — Native Pi context | Merged ([#29](https://github.com/rawmnr/lemma/pull/29)). |
| P2.0-D2-A — Workspace read handlers | Merged ([#30](https://github.com/rawmnr/lemma/pull/30)); native tool registration remains separate. |

**Next:** complete native agent read integration, controlled mutations and reflection, then expose the learning model through the learner-facing Atlas, tutoring, practice, goals and discovery experiences. P3 proactive preparation, broader automation and an external agent ecosystem remain future directions rather than shipped features.

Follow the [roadmap](docs/roadmap.md) and [P2 specification](docs/p2-learning-core.md) for scope and acceptance gates; consult individual merged PRs for integration status, since some increment reports preserve their original pre-merge status. The [D2-A qualification record](docs/p2-0-d2-a-read-tool-foundation.md) documents passing platform CI, browser tests and clean-database restore on its reviewed revision. Fake-provider and synthetic-device tests are not evidence of live model quality or manual stylus performance.

## Documentation

| Start here | Reference |
| --- | --- |
| Product direction | [Vision](docs/product.md) · [MVP specification](docs/mvp-spec.md) · [Roadmap](docs/roadmap.md) |
| Learning core | [P2 specification](docs/p2-learning-core.md) · [Knowledge graph](docs/p2-0-a-knowledge-graph.md) · [Mastery](docs/p2-0-b-evidence-mastery.md) · [Memory](docs/p2-0-c-personal-memory.md) |
| Agent runtime | [Native Pi context](docs/p2-0-d1-native-pi-context.md) · [Workspace read foundation](docs/p2-0-d2-a-read-tool-foundation.md) · [Architecture decisions](docs/adr/) |
| Deployment | [Self-hosted guide](deploy/README.md) · [Architecture](docs/architecture.md) · [Environment example](.env.example) |
| Hardware and multimodal | [Android client](apps/android/README.md) · [BOOX qualification](docs/p1-boox-qualification.md) · [Native ink](docs/p1-2-c-native-ink.md) · [Ink sync](docs/p1-2-d1-v2-native-sync.md) · [Multimodal Ask](docs/p1-2-d2-multimodal-ask.md) · [Native audio](docs/p1-3-b-native-audio.md) |
| Contributing | [Agent development instructions](AGENTS.md) · [Glossary](GLOSSARY.md) · [Pedagogical skills](skills/README.md) · [Issues](https://github.com/rawmnr/lemma/issues) |

For contributions, keep changes focused, preserve ownership and durability invariants, distinguish automated checks from physical/provider qualification, and document changes to architectural contracts. See `AGENTS.md` before making changes.

## Inspiration

- [Kainote](https://github.com/geeknarrator/kainote) — agent-delivered reading and handwritten margin questions.
- [Jane Street Socratic Tutor](https://github.com/janestreet/agent_skills/blob/main/socratic-tutor/SKILL.md) — diagnostic placement, structured tutoring and demonstrated mastery.
- [Pi](https://pi.dev/) — extensible agent runtime and native session lifecycle.
- [Onyx Android SDK examples](https://github.com/onyx-intl/OnyxAndroidDemo) — pen and e-ink integration.

LEMMA is an independent project and is not affiliated with these projects or with BOOX.

## License

A project license has not yet been selected. A public repository is not a grant of open-source redistribution rights. Third-party dependencies and the optional ONYX SDK have their own licensing terms; ONYX APK redistribution is not authorized by the current qualification.
