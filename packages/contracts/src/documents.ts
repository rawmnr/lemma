import { z } from "zod";

const text = (max: number) => z.string().trim().min(1).max(max);
const heading = z.strictObject({
  type: z.literal("heading"),
  level: z.union([z.literal(2), z.literal(3)]),
  text: text(200),
});
const paragraph = z.strictObject({
  type: z.literal("paragraph"),
  text: text(4000),
});
const equation = z.strictObject({
  type: z.literal("equation"),
  latex: text(1500),
});
const code = z.strictObject({
  type: z.literal("code"),
  language: text(40).optional(),
  code: z
    .string()
    .max(4000)
    .refine((value) => value.trim().length > 0),
});
const example = z.strictObject({
  type: z.literal("example"),
  title: text(200),
  text: text(4000),
});
const exercise = z.strictObject({
  type: z.literal("exercise"),
  prompt: text(4000),
});

export const generatedDocumentSchema = z.strictObject({
  version: z.literal(1),
  title: text(200),
  summary: text(1000),
  blocks: z
    .array(
      z.discriminatedUnion("type", [
        heading,
        paragraph,
        equation,
        code,
        example,
        exercise,
      ]),
    )
    .min(1)
    .max(40),
});

const identity = { id: z.uuid() };
export const documentBlockTypeSchema = z.enum([
  "heading",
  "paragraph",
  "equation",
  "code",
  "example",
  "exercise",
]);
export const headingBlockSchema = heading.extend(identity);
export const paragraphBlockSchema = paragraph.extend(identity);
export const equationBlockSchema = equation.extend(identity);
export const codeBlockSchema = code.extend(identity);
export const exampleBlockSchema = example.extend(identity);
export const exerciseBlockSchema = exercise.extend(identity);
/** Canonical immutable block: one of the six block types plus its id. */
export const documentBlockSchema = z.discriminatedUnion("type", [
  headingBlockSchema,
  paragraphBlockSchema,
  equationBlockSchema,
  codeBlockSchema,
  exampleBlockSchema,
  exerciseBlockSchema,
]);
export const documentAstSchema = generatedDocumentSchema
  .extend({
    blocks: z.array(documentBlockSchema).min(1).max(40),
  })
  .refine(
    (ast) =>
      new Set(ast.blocks.map((block) => block.id)).size === ast.blocks.length,
    "Block IDs must be unique",
  );

export const documentGenerationRequestSchema = z.strictObject({
  idempotencyKey: z.uuid(),
  prompt: text(4000),
});

const publication = {
  ...identity,
  revisionId: z.uuid(),
  publishedAt: z.iso.datetime(),
};
export const documentSummarySchema = z.strictObject({
  ...publication,
  title: text(200),
});
export const publishedDocumentSchema = z.strictObject({
  ...publication,
  ast: documentAstSchema,
});
export type GeneratedDocument = z.infer<typeof generatedDocumentSchema>;
export const documentDraftSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("draft"), ast: documentAstSchema }),
  z.strictObject({ status: z.literal("published"), ...identity }),
  z.strictObject({ status: z.literal("discarded") }),
]);

export type DocumentAst = z.infer<typeof documentAstSchema>;
export type DocumentBlock = z.infer<typeof documentBlockSchema>;
export type DocumentBlockType = z.infer<typeof documentBlockTypeSchema>;
export type DocumentSummary = z.infer<typeof documentSummarySchema>;
export type PublishedDocument = z.infer<typeof publishedDocumentSchema>;
export type DocumentDraft = z.infer<typeof documentDraftSchema>;
