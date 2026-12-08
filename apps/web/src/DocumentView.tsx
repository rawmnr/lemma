import type { DocumentAst } from "@lemma/contracts";

type Block = DocumentAst["blocks"][number];

function BlockView({ block }: { block: Block }) {
  switch (block.type) {
    case "heading":
      return block.level === 2 ? <h2>{block.text}</h2> : <h3>{block.text}</h3>;
    case "paragraph":
      return <p>{block.text}</p>;
    case "equation":
      return <p className="block-equation">{block.latex}</p>;
    case "code":
      return (
        <div className="block-code">
          {block.language && (
            <span className="block-code-lang">{block.language}</span>
          )}
          <pre>
            <code>{block.code}</code>
          </pre>
        </div>
      );
    case "example":
      return (
        <div className="block-example">
          <h4>{block.title}</h4>
          <p>{block.text}</p>
        </div>
      );
    case "exercise":
      return (
        <div className="block-exercise">
          <p>{block.prompt}</p>
        </div>
      );
  }
}

/**
 * Renders a document AST as semantic React markup. Block text is always
 * rendered as plain text nodes: no markup parsing, HTML injection, remote
 * embeds, or executable math/code.
 */
export function DocumentView({
  ast,
  byline,
}: {
  ast: DocumentAst;
  /** Optional provenance line shown above the title. */
  byline?: string;
}) {
  return (
    <article className="document">
      {byline && <p className="muted small">{byline}</p>}
      <h1>{ast.title}</h1>
      {ast.summary && <p className="lede">{ast.summary}</p>}
      {ast.blocks.map((block) => (
        <BlockView key={block.id} block={block} />
      ))}
    </article>
  );
}
