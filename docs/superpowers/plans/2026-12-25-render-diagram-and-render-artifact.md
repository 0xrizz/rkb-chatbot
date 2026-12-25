# Render Diagram & Render Artifact Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or native in-session execution to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Organise workstation-only visual asset renderers into two clean, testable, zero-runtime-coupling directories: `scripts/render-diagram/` (migrating `scripts/render-diagrams.ts`) and `scripts/render-artifact/` (reproducible shadcn-styled dark-zinc PNG renderer for eval cards).

**Architecture:** Both renderers are standalone Bun TypeScript modules with narrow public interfaces, pure testable cores (no Chrome or `pele` needed for unit tests), and zero new npm/Python/React/Tailwind dependencies. Neither directory is referenced or mounted by `bot/`, `hermes/`, `workers/`, `workflows/`, or any `docker-compose*.yml`.

**Tech Stack:** Bun `1.4.4` (`bun:test`, `Bun.spawnSync`), `obsidianmd/pele` (`PELE_PATH` cached locally), `Excalifont-Regular.woff2`, headless `google-chrome` (`CHROME_BIN` fallback), HTML/CSS using semantic shadcn tokens.

**Spec:** Session Brain dossiers `RSH-render-dirs-design.md`, `RSH-diagram-and-eval-renderers.md`, and locked decisions `Q1`–`Q6`.

## Global Constraints

- Workstation-only documentation tools: zero references/mounts in `docker-compose.{dev,preprod,prod}.yml`, `bot/`, `hermes/`, `workers/`, or `workflows/`.
- Zero new `package.json`, React, Tailwind, or `shadcn` npm packages.
- Strict HTML escaping on all dynamic strings in `scripts/render-artifact/template.ts`; zero external CDN URLs.
- Follow `/shadcn` visual discipline in pure CSS: semantic tokens (`--background`, `--foreground`, `--card`, `--card-foreground`, `--muted`, `--muted-foreground`, `--border`, `--primary`, `--secondary`, `--success`, `--warning`, `--radius`), Card/Badge/Table/Separator composition, `flex`/`grid` + `gap` spacing (no `space-y-*`).
- Promptfoo parser MUST read counts from `results.stats` / `failureReason`, never `Boolean(item.error)` (Promptfoo sets `item.error` on assertion failures even when `stats.errors === 0`).
- Target branch: `docs/update-documentation` (updates PR `#28`). Do NOT push/merge until verified.

## Review Focus

1. **Promptfoo `item.error` quirk:** A row with `success: false`, `failureReason: 1`, non-empty `item.error`, and `results.stats.errors === 0` must count as a failure, not an error. (Pinned in Task 2.)
2. **XSS / malformed text in HTML template:** `<script>`, `&`, `"`, and `'` inside suite names, notes, or commit SHAs must be HTML-escaped before rendering. (Pinned in Task 2.)
3. **Missing `PELE_PATH` or `CHROME_BIN`:** Both CLIs must fail cleanly with actionable non-zero exit messages (no cryptic stack traces). (Pinned in Tasks 1 & 2.)
4. **Pure offline testability:** `scripts/render-diagram/render.test.ts` uses a fake `render` adapter; `scripts/render-artifact/render.test.ts` tests schema parsing + HTML building with zero Chrome invocations. (Pinned in Tasks 1 & 2.)
5. **Runtime isolation:** `scripts/README.md` explicitly documents both directories as workstation-only; zero edits to `docker-compose*.yml`, `bot/`, `hermes/`, `workers/`, or `workflows/`. (Pinned in Task 3.)

---

### Task 1: Migrate `scripts/render-diagrams.ts` -> `scripts/render-diagram/`

**Files:**
- Create: `scripts/render-diagram/theme.ts`
- Create: `scripts/render-diagram/render.ts`
- Create: `scripts/render-diagram/index.ts`
- Delete: `scripts/render-diagrams.ts`
- Test: `scripts/render-diagram/render.test.ts`

**Interfaces:**
- Produces:
  - `theme.ts`: `loadExcalifontBase64(fontPath?: string): string`, `injectTheme(svg: string, slug: string, title: string, themeStyle?: string): string`, `toTitle(slug: string): string`
  - `render.ts`: `DIAGRAM_NAMES: Record<string, string[]>`, `loadPele(fallbackPath?: string): Promise<PeleModule>`, `walkMarkdown(dir: string): string[]`, `renderAllDiagrams(opts: RenderOptions): Promise<RenderSummary>` (accepts injectable `render` fn for offline tests)
  - `index.ts`: CLI entrypoint supporting `--embed` and `--help`

- [ ] **Step 1: Write failing unit tests in `scripts/render-diagram/render.test.ts`**
  Cover: `toTitle("c4-l3-hermes-components")`, `injectTheme()` adds `<title>`, `<desc>`, `aria-labelledby`, `role="img"`, and `<style>`, XML-escapes `<>&` in title, and `renderAllDiagrams()` with a fake `render` adapter writes SVGs for mapped Mermaid blocks without invoking `pele` or overwriting Markdown when `embed: false`.
- [ ] **Step 2: Run test to verify it fails**
  Run: `bun test scripts/render-diagram/render.test.ts`
  Expected: FAIL (modules not found).
- [ ] **Step 3: Implement `theme.ts`, `render.ts`, `index.ts` and remove `scripts/render-diagrams.ts`**
  Preserve the exact `Excalifont` dark-monochrome CSS tokens and `DIAGRAM_NAMES` mapping from `scripts/render-diagrams.ts`. Keep `PELE_PATH` env support with a clear error message mentioning the cached path hint when missing.
- [ ] **Step 4: Run tests & verify smoke render**
  Run: `bun test scripts/render-diagram/render.test.ts`
  Expected: PASS.
- [ ] **Step 5: Commit**
  ```bash
  git add scripts/render-diagram/ && git rm scripts/render-diagrams.ts
  git commit -m "refactor(scripts): move diagram renderer into scripts/render-diagram/"
  ```

---

### Task 2: Build `scripts/render-artifact/` (shadcn Dark-Zinc Eval Card Renderer)

**Files:**
- Create: `scripts/render-artifact/schema.ts`
- Create: `scripts/render-artifact/template.ts`
- Create: `scripts/render-artifact/screenshot.ts`
- Create: `scripts/render-artifact/index.ts`
- Create: `scripts/render-artifact/manifests/eval-hermes-v1-2-0.json`
- Test: `scripts/render-artifact/render.test.ts`

**Interfaces:**
- Produces:
  - `schema.ts`: `EvalArtifactManifest`, `EvalKpi`, `EvalRow`, `EvalPanel`, `validateManifest(raw: unknown): EvalArtifactManifest`, `parsePromptfooSummary(raw: unknown): { successes: number; failures: number; errors: number; total: number }`, `parseStage1Summary(raw: unknown): { passed: number; failed: number; errors: number; total: number }`
  - `template.ts`: `escapeHtml(text: string): string`, `renderEvalArtifactHtml(manifest: EvalArtifactManifest): string`
  - `screenshot.ts`: `resolveChromeBin(env?: Record<string, string | undefined>): string`, `captureHtmlToPng(opts: CaptureOptions): CaptureResult` (uses `Bun.spawnSync` with timeout and actionable error if Chrome binary is missing or exits non-zero)
  - `index.ts`: CLI supporting `--manifest <path>`, `--out <path>`, `--html-only`, and `--help`

- [ ] **Step 1: Write failing unit tests in `scripts/render-artifact/render.test.ts`**
  Cover:
  - `parsePromptfooSummary()` reads `results.stats` and treats rows with `failureReason: 1` + non-empty `item.error` + `stats.errors === 0` as failures, NOT errors.
  - `parseStage1Summary()` extracts `passed`, `failed`, `errors`, `total`.
  - `validateManifest()` rejects missing required fields cleanly.
  - `renderEvalArtifactHtml()` escapes `<script>&"'`, includes semantic shadcn CSS tokens (`--background`, `--card`, `--muted-foreground`, `--border`, `--radius`), uses `flex`/`grid` + `gap` (zero `space-y-`), and contains zero `https://` / `http://` CDN links.
  - `resolveChromeBin()` honors `CHROME_BIN` and throws an actionable error when absent.
- [ ] **Step 2: Run test to verify it fails**
  Run: `bun test scripts/render-artifact/render.test.ts`
  Expected: FAIL (modules not found).
- [ ] **Step 3: Implement `schema.ts`, `template.ts`, `screenshot.ts`, `index.ts`, and `manifests/eval-hermes-v1-2-0.json`**
  Populate `manifests/eval-hermes-v1-2-0.json` with the exact verified `2026-12-25` (`103ebe6`, `deepseek-v4.1-flash-1017` + `claude-sonnet-5`) results matching `docs/specs/eval-hermes/spec.md` and `README.md`. Use semantic shadcn CSS tokens + Card/Badge/Table/Separator composition in `template.ts` with system sans/mono fonts.
- [ ] **Step 4: Run tests & regenerate `docs/assets/screenshots/edd-deepeval-promptfoo.png`**
  Run:
  ```bash
  bun test scripts/render-artifact/render.test.ts
  bun run scripts/render-artifact/index.ts
  file docs/assets/screenshots/edd-deepeval-promptfoo.png
  ```
  Expected: PASS + `2560 x 1320` PNG written.
- [ ] **Step 5: Visually inspect regenerated PNG and commit**
  ```bash
  git add scripts/render-artifact/ docs/assets/screenshots/edd-deepeval-promptfoo.png
  git commit -m "feat(scripts): add reusable shadcn eval renderer under scripts/render-artifact/"
  ```

---

### Task 3: Wire `.mise.toml` Tasks & Document Workstation-Only Isolation in `scripts/README.md`

**Files:**
- Modify: `.mise.toml` (append `[tasks."render:diagram"]` and `[tasks."render:artifact"]`)
- Modify: `scripts/README.md` (add `Workstation-Only Doc Renderers` section stating zero coupling to dev/preprod/prod runtime stacks)

- [ ] **Step 1: Add `render:diagram` and `render:artifact` tasks to `.mise.toml`**
  - `render:diagram`: `bun run scripts/render-diagram/index.ts`
  - `render:artifact`: `bun run scripts/render-artifact/index.ts`
- [ ] **Step 2: Update `scripts/README.md`**
  Add concise table for `scripts/render-diagram/` and `scripts/render-artifact/` + explicit note that neither directory is imported or mounted by `bot/`, `hermes/`, `workers/`, `workflows/`, or `docker-compose*.yml`.
- [ ] **Step 3: Verify `mise` tasks, Biome check, and runtime isolation**
  Run:
  ```bash
  bun test scripts/render-diagram/render.test.ts scripts/render-artifact/render.test.ts
  mise x bun -- bunx biome check scripts/render-diagram scripts/render-artifact || true
  rg -n "render-diagram|render-artifact" docker-compose*.yml bot/ hermes/ workers/ workflows/ || echo "ISOLATED"
  ```
  Expected: All unit tests pass and `ISOLATED` printed.
- [ ] **Step 4: Commit & push to PR `#28`**
  ```bash
  git add .mise.toml scripts/README.md
  git commit -m "docs(scripts): document workstation-only render tasks and runtime isolation"
  git push origin docs/update-documentation
  ```

---

## Execution Handoff

> **Plan complete and saved to `docs/superpowers/plans/2026-12-25-render-diagram-and-render-artifact.md`. Please review the plan. Which execution approach would you prefer?**
>
> - **Subagent-driven** — Fresh subagent per task with independent review after each slice.
> - **Native** — I implement Tasks 1–3 directly in this session, run all tests + visual PNG check, commit, and push to PR `#28`.
>
> **For this plan I recommend Native**, because all 3 tasks are small, self-contained, zero-runtime-risk TypeScript/config additions with offline `bun test` coverage. Does the plan capture what you want, and which approach should we use?
