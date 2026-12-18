import { formatDate } from "../../format";
import {
  useEntityConversations,
  type EntityConversationSubjectKind,
} from "./data";
import {
  AtlasRow,
  CollectionStatus,
  CollectionTitle,
  SectionReturn,
} from "./ui";

const CONVERSATIONS_HEADING = "atlas-conversations-heading";

/**
 * P2.0-F (#59): the "Conversations" section of an Atlas entity detail page.
 * Lists the owner's global conversations attached to this entity via their
 * typed subject, newest activity first, bounded and keyset-paginated like the
 * other Atlas listings. Each row shows the generated title (or the
 * "Learning conversation" fallback) and the last activity date, and opens
 * the conversation in the Agent. An entity without conversations renders the
 * empty state — never an error.
 */
export function EntityConversations({
  id,
  kind,
}: {
  id: string;
  kind: EntityConversationSubjectKind;
}) {
  const page = useEntityConversations(id, kind);
  return (
    <section
      className="editorial-section"
      aria-labelledby={CONVERSATIONS_HEADING}
    >
      <CollectionTitle
        id={CONVERSATIONS_HEADING}
        title="Conversations"
        label="conversations"
        page={page}
      />
      {page.items && page.items.length > 0 && (
        <ul className="list">
          {page.items.map((conversation) => (
            <AtlasRow
              key={conversation.id}
              title={conversation.title ?? "Learning conversation"}
              href={`#/agent/${encodeURIComponent(conversation.id)}`}
            >
              Updated {formatDate(conversation.updatedAt)}
            </AtlasRow>
          ))}
        </ul>
      )}
      <CollectionStatus
        page={page}
        label="conversations"
        empty="No conversations about this entity yet."
      />
      {(page.items?.length ?? 0) > 10 && <SectionReturn />}
    </section>
  );
}
