# Q3 sign-in UX evidence

The production sign-in page was captured at DPR 1 in separate fresh Chromium contexts at each viewport. Screenshots are full-page browser captures; before and after used the same profile sizes and Chromium build.

| Profile | Viewport (CSS px) | Before | After |
| --- | ---: | --- | --- |
| D | 1440 × 1000 | [before](U-05-D-before.png) | [after](U-05-D-after.png) |
| B | 992 × 1225 | [before](U-05-B-before.png) | [after](U-05-B-after.png) |
| K | 992 × 510 | [before](U-05-K-before.png) | [after](U-05-K-after.png) |
| N | 320 × 800 | [before](U-05-N-before.png) | [after](U-05-N-after.png) |

## Candidate and browser identity

- Before screenshot source: `c5cce5aa0b1deb0de654ce5950ca226f754aebe3`; app image `rawmnr/lemma-platform:q3-signin-ux`, manifest-list digest `sha256:f06523a0882859e294b5e87ac86c37c7e718a65a50dc99e25258e88e4905c354`.
- Original after screenshot source: `bee181c01ea32624c60a98cb466f86d8ac981b9d`; app image `rawmnr/lemma-platform:q3-signin-ux`, manifest-list digest `sha256:e375bf2491f16f680d689ca73caf412a9b7b7deba6da12ada5fb0853bd7675eb`.
- System-relative follow-up source: `95b02001da4c4be2f954d7f97188bc86c7b4e0c9`; app image `rawmnr/lemma-platform:q3-signin-ux`, manifest-list digest `sha256:3271da5b6d9eba376406b2e93190dc5a8858c3be86ce25882c1ba77c24ba4a2b`.
- Browser: Playwright Chromium / Chrome for Testing `159.0.8154.6` (build 1255), DPR 1.
- Application origin: `http://127.0.0.1:31503`; synthetic, signed-out sessions.

The D/B/K/N screenshots remain attributed to their original exact build identities above. Follow-up screenshots from the rem build at default browser font size were byte-identical to the retained after images, so they were not replaced.

## Results

The baseline acceptance run failed in D/B/K/N: both form labels computed to `13px` where `16px` was required. The source issue separately measured the baseline inputs at `13px` and `38px` high, and the submit action at `42px` high. The fixed-pixel candidate passed those four profiles. A follow-up test against the fixed-pixel candidate reproduced the system-font issue: default D/B/K/N passed but the 20px root-font profile failed (`16px` received, `20px` expected). The rem-based candidate passed all five cases: form text follows the root size (16px at default; 20px at enlarged root), controls remain at least `48 × 48px`, keyboard traversal is Email → Password → Sign in with a visible outline, and the document has no horizontal overflow.

Targeted checks:

- Fixed-pixel candidate: `playwright test e2e/signin-ux.spec.ts` — 4/4 passed; large-root case reproduced the regression.
- Rem-based candidate: `playwright test e2e/signin-ux.spec.ts` — 5/5 passed against the built app.
- `vitest run src/auth.test.tsx` — 10/10 passed.
- `playwright test e2e/platform.spec.ts -g 'admin probes an explicit keyless provider without any API key'` — 1/1 passed on the synthetic stack (includes the existing admin sign-in flow).
