import type { PublishedDocument } from "@lemma/contracts";

const blockId = (index: number) =>
  `10000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
const passage =
  "En physique, l'énergie reste une grandeur fondamentale. Cette méthode permet de comparer des observations et de vérifier une hypothèse sans confondre une mesure et une explication. ";

export const scientificLesson: PublishedDocument = {
  id: "20000000-0000-4000-8000-000000000001",
  revisionId: "30000000-0000-4000-8000-000000000001",
  publishedAt: "2026-12-01T10:00:00.000Z",
  ast: {
    version: 1,
    title: "La conservation de l'énergie",
    summary:
      "Un guide scientifique en français avec équations, exemple, code et exercice.",
    blocks: [
      { id: blockId(1), type: "heading", level: 2, text: "Principe général" },
      {
        id: blockId(2),
        type: "paragraph",
        text: "La relation $E = mc^2$ relie masse et énergie. La rédaction française conserve ses accents, comme énergie et accélération.",
      },
      {
        id: blockId(3),
        type: "equation",
        latex: "\\int_0^1 x^2\\,dx = \\frac{1}{3}",
      },
      {
        id: blockId(4),
        type: "example",
        title: "Exemple : chute libre",
        text: "La hauteur évolue selon $h(t)=h_0-\\frac{1}{2}gt^2$.",
      },
      {
        id: blockId(5),
        type: "code",
        language: "python",
        code: "g = 9.81\nhauteur = h0 - 0.5 * g * temps**2\nprint(hauteur)",
      },
      {
        id: blockId(6),
        type: "exercise",
        prompt:
          "Une masse tombe. Calculez sa vitesse après deux secondes. Expliquez chaque étape.",
      },
      {
        id: blockId(7),
        type: "equation",
        latex: "\\href{https://attacker.invalid/steal}{ouvrir} + \\frac{1}{",
      },
      ...Array.from({ length: 10 }, (_, index) => ({
        id: blockId(index + 8),
        type: "paragraph" as const,
        text: `${index + 1}. ${passage.repeat(3)}`,
      })),
      {
        id: blockId(18),
        type: "code",
        language: "text",
        code: Array.from(
          { length: 20 },
          (_, index) => `near-capacity first block line ${index + 1}`,
        ).join("\n"),
      },
      {
        id: blockId(19),
        type: "code",
        language: "text",
        code: Array.from(
          { length: 18 },
          (_, index) => `near-capacity second block line ${index + 1}`,
        ).join("\n"),
      },
      {
        id: blockId(20),
        type: "paragraph",
        text: "antidisestablishmentarianism".repeat(128),
      },
      {
        id: blockId(21),
        type: "code",
        language: "text",
        code: Array.from(
          { length: 78 },
          (_, index) =>
            `ligne ${index + 1} : décrire précisément le raisonnement physique et l'observation`,
        ).join("\n"),
      },
    ],
  },
};
