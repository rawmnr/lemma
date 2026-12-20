import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, test } from "@playwright/test";

const profiles = [
  { name: "D", width: 1440, height: 1000 },
  { name: "B", width: 992, height: 1225 },
  { name: "K", width: 992, height: 510 },
  { name: "N", width: 320, height: 800 },
  { name: "D-large-root", width: 1440, height: 1000, rootFontSize: 20 },
] as const;

for (const profile of profiles) {
  test(`sign-in controls meet UX contract at ${profile.name}`, async ({
    page,
  }) => {
    await page.setViewportSize({
      width: profile.width,
      height: profile.height,
    });
    await page.goto("/");
    if (profile.rootFontSize) {
      await page.addStyleTag({
        content: `:root { font-size: ${profile.rootFontSize}px !important; }`,
      });
      expect(
        await page.evaluate(
          () => getComputedStyle(document.documentElement).fontSize,
        ),
      ).toBe(`${profile.rootFontSize}px`);
    }
    const expectedFontSize = `${profile.rootFontSize ?? 16}px`;
    const email = page.getByLabel("Email");
    const password = page.getByLabel("Password");
    const submit = page.getByRole("button", { name: "Sign in" });
    await expect(email).toBeVisible();
    await expect(password).toBeVisible();
    await expect(submit).toBeVisible();

    const screenshotDir = process.env["SIGNIN_SCREENSHOT_DIR"];
    if (screenshotDir) {
      await mkdir(screenshotDir, { recursive: true });
      await page.screenshot({
        path: resolve(
          screenshotDir,
          `U-05-${profile.name}-${process.env["SIGNIN_SCREENSHOT_STAGE"] ?? "capture"}.png`,
        ),
        fullPage: true,
      });
    }

    for (const label of [
      page.getByText("Email", { exact: true }),
      page.getByText("Password", { exact: true }),
    ]) {
      expect(
        await label.evaluate((element) => getComputedStyle(element).fontSize),
      ).toBe(expectedFontSize);
    }
    for (const control of [email, password, submit]) {
      expect(
        await control.evaluate((element) => getComputedStyle(element).fontSize),
      ).toBe(expectedFontSize);
      const box = await control.boundingBox();
      expect(box, `${profile.name}: sign-in control has a box`).not.toBeNull();
      expect(
        box!.width,
        `${profile.name}: sign-in control is at least 48px wide`,
      ).toBeGreaterThanOrEqual(48);
      expect(
        box!.height,
        `${profile.name}: sign-in control is at least 48px tall`,
      ).toBeGreaterThanOrEqual(48);
    }

    await expect(email).toBeFocused();
    for (const control of [email, password, submit]) {
      await expect(control).toBeFocused();
      const outline = await control.evaluate((element) => {
        const style = getComputedStyle(element);
        return {
          style: style.outlineStyle,
          width: Number.parseFloat(style.outlineWidth),
        };
      });
      expect(
        outline.style,
        `${profile.name}: keyboard focus has an outline`,
      ).not.toBe("none");
      expect(
        outline.width,
        `${profile.name}: keyboard focus is visible`,
      ).toBeGreaterThan(0);
      if (control !== submit) await page.keyboard.press("Tab");
    }
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
      `${profile.name}: sign-in has no horizontal overflow`,
    ).toBeLessThanOrEqual(profile.width);
  });
}
