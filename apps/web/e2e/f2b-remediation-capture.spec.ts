import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import {
  C,
  D,
  FANOUT,
  LONG_CAPABILITY,
  LONG_SKILL,
  S,
  estimate,
  installAtlasApi,
  ok,
} from "./fixtures/f2b-atlas";

// Paired R9 stress captures. Each viewport runs the same sequence so the same
// filenames exist in the BEFORE (reviewed baseline, da8ff0f) and AFTER
// (remediation) capture sets. The reviewed baseline is the only prerelease
// build without the remediated surface; its equivalent helpers are selected
// with LEMMA_F2B_CAPTURE_BASELINE=1 and are never used by the permanent
// remediated tests:
//   LEMMA_F2B_CAPTURE_BASELINE=1 LEMMA_F2B_CAPTURE_DIR=<dir> \
//   LEMMA_E2E_BASE_URL=http://127.0.0.1:4174 npx playwright test f2b-remediation-capture
const BASELINE = process.env["LEMMA_F2B_CAPTURE_BASELINE"] === "1";

const VIEWPORTS = [
  ["boox", { width: 992, height: 1225 }],
  ["desktop", { width: 1440, height: 1000 }],
  ["short", { width: 992, height: 510 }],
  ["narrow", { width: 320, height: 510 }],
] as const;

const root = "/#/atlas";
const domain = (id: string) => `${root}/domains/${id}`;
const concept = (id: string) => `${root}/concepts/${id}`;
const skill = (id: string) => `${root}/skills/${id}`;
const heading = (page: Page, name: string) =>
  page.getByRole("heading", { name, exact: true });
const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true });
const current = (page: Page) =>
  page.getByRole("region", { name: "Current estimate" });
const history = (page: Page) =>
  page.getByRole("region", { name: "Evidence history" });

async function capture(page: Page, name: string) {
  const dir = process.env["LEMMA_F2B_CAPTURE_DIR"];
  if (!dir) return;
  await mkdir(dir, { recursive: true });
  await page.screenshot({ path: join(dir, `${name}.png`) });
}

// --- Baseline-equivalent helpers (capture spec only, env-gated) ---
const CORRECT_TID = {
  Partial: "correct-partial",
  "Not acquired": "correct-not_acquired",
  Acquired: "correct-acquired",
} as const;

async function openHistory(page: Page) {
  if (!BASELINE) await button(page, "Show observation history").click();
}

async function dispatchCorrection(
  page: Page,
  label: keyof typeof CORRECT_TID,
  note: string,
) {
  if (!BASELINE) {
    await button(page, "Edit estimate").click();
    if (note) await page.getByLabel("Correction note").fill(note);
    await page
      .getByRole("combobox", { name: "Estimate", exact: true })
      .selectOption({ label });
    await button(page, "Save").click();
  } else {
    // The baseline dispatches on the choice itself, which disables the note.
    if (note) await page.getByLabel("Correction note").fill(note);
    await page.getByTestId(CORRECT_TID[label]).click();
  }
}

async function expectEditorClosed(page: Page) {
  if (!BASELINE)
    await expect(
      page.getByRole("combobox", { name: "Estimate", exact: true }),
    ).toHaveCount(0);
}

for (const [profile, viewport] of VIEWPORTS) {
  test(`R9 stress capture · ${profile}`, async ({ page, context }) => {
    const api = await installAtlasApi(context, {
      size: FANOUT,
      evidence: 40,
      subdomains: 60,
      mapped: 60,
      longTitle: true,
      longName: true,
      longRationale: true,
    });
    await page.setViewportSize(viewport);
    const section = (name: string) =>
      page.getByRole("region", { name, exact: true });

    // 1. Large domain with many concepts AND children: top (section nav and
    //    intro), then the long list around its continuation control.
    await page.goto(domain(D.literature));
    await expect(section("Concepts").getByRole("link")).toHaveCount(20);
    await expect(section("Subdomains").getByRole("link")).toHaveCount(20);
    await capture(page, `stress-domain-${profile}`);
    if (BASELINE) await heading(page, "Subdomains").scrollIntoViewIfNeeded();
    else {
      await page
        .getByRole("navigation", { name: "On this page" })
        .getByRole("button", { name: "Subdomains" })
        .click();
      await expect(heading(page, "Subdomains")).toBeFocused();
    }
    await capture(page, `stress-domain-more-${profile}`);

    // 2. 205-skill concept with all depth groups.
    await page.goto(concept(C.verbs));
    await expect(heading(page, "動詞の活用")).toBeVisible();
    await expect(
      section("Skills").getByRole("link", { includeHidden: true }),
    ).toHaveCount(20);
    await page.locator("#atlas-skills-heading").scrollIntoViewIfNeeded();
    if (!BASELINE) {
      await expect(page.locator("details.atlas-depth")).toHaveCount(3);
      await expect(page.locator("details.atlas-depth[open]")).toHaveCount(0);
    }
    await capture(page, `stress-concept-deep-${profile}`);
    if (!BASELINE) {
      const groups = page.locator("details.atlas-depth");
      for (const name of ["Foundational", "Intermediate", "Advanced"]) {
        await groups.filter({ hasText: name }).locator("summary").click();
      }
      await expect(page.locator("details.atlas-depth[open]")).toHaveCount(3);
      await page.locator("#atlas-skills-heading").scrollIntoViewIfNeeded();
      await capture(page, `stress-concept-deep-open-${profile}`);
    }

    // 3. Long evidence history with a near-limit rationale, then the
    //    near-limit mixed-script title on its own skill.
    await page.goto(skill(S.identify));
    await expect(
      current(page).getByTestId("mastery-state").first(),
    ).toBeVisible();
    await openHistory(page);
    await expect(history(page).getByRole("listitem")).toHaveCount(5);
    await page.locator("#atlas-evidence-heading").scrollIntoViewIfNeeded();
    await capture(page, `stress-skill-long-${profile}`);
    for (let loaded = 5; loaded < 40; loaded += 20) {
      await button(page, "Load more observations").scrollIntoViewIfNeeded();
      await button(page, "Load more observations").click();
      await expect(history(page).getByRole("listitem")).toHaveCount(
        Math.min(loaded + 20, 40),
      );
    }
    await history(page)
      .getByRole("listitem")
      .last()
      .locator("strong")
      .first()
      .scrollIntoViewIfNeeded();
    await capture(page, `stress-skill-history-${profile}`);

    await page.goto(skill(LONG_SKILL));
    await expect(heading(page, LONG_CAPABILITY)).toBeVisible();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(viewport.width);
    await capture(page, `stress-title-nearlimit-${profile}`);
    if (profile === "narrow") {
      await page.locator("#atlas-estimate-heading").scrollIntoViewIfNeeded();
      await capture(page, `stress-title-estimate-${profile}`);
    }

    // 4. Correction editor dispatch states: pending, conflict, unconfirmed.
    await page.goto(skill(S.identify));
    await expect(
      current(page).getByTestId("mastery-state").first(),
    ).toContainText("Acquired");
    const { promise: pendingGate, resolve: releasePending } =
      Promise.withResolvers<void>();
    api.intercept = async (url, next, method) => {
      if (method !== "POST" || !url.pathname.endsWith("/corrections"))
        return next();
      await pendingGate;
      return next();
    };
    await dispatchCorrection(page, "Partial", "Pending capture");
    await expect(
      page.getByText("Saving correction…", { exact: true }),
    ).toBeVisible();
    await expectEditorClosed(page);
    await capture(page, `stress-correction-pending-${profile}`);
    releasePending();
    await expect(
      current(page).getByTestId("mastery-state").first(),
    ).toContainText("Partial · declared");

    // A competing revision then makes the next dispatch a conflict.
    api.intercept = undefined;
    api.projections.set(
      S.identify,
      estimate(S.identify, "partial", "inferred", 42),
    );
    await dispatchCorrection(page, "Not acquired", "");
    await expect(
      page.getByText(/review the refreshed estimate/i),
    ).toBeVisible();
    await expectEditorClosed(page);
    await capture(page, `stress-correction-conflict-${profile}`);

    // Unconfirmed: the server commits once, then reports a malformed body.
    let respondMalformed = false;
    api.intercept = async (url, next, method) => {
      if (method !== "POST" || !url.pathname.endsWith("/corrections"))
        return next();
      if (!respondMalformed) return next();
      next(); // Commit once; report an intentionally malformed body.
      return ok({ mastery: { state: "unknown-from-proxy" } });
    };
    respondMalformed = true;
    await expect(
      current(page).getByTestId("mastery-state").first(),
    ).toContainText("Partial · inferred");
    await dispatchCorrection(page, "Not acquired", "");
    await expect(page.getByTestId("correction-ambiguous")).toBeVisible();
    await expectEditorClosed(page);
    await button(page, "Retry correction").scrollIntoViewIfNeeded();
    await capture(page, `stress-correction-unconfirmed-${profile}`);
    respondMalformed = false;
    await button(page, "Retry correction").click();
    await expect(
      current(page).getByTestId("mastery-state").first(),
    ).toContainText("Not acquired");
  });
}
