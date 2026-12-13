import { useEffect, useRef, useState } from "react";
import type {
  GraphConceptDetail,
  GraphDomainDetail,
  GraphSearchCandidate,
  GraphSearchKind,
  GraphSkillDetail,
  MasteryObservation,
  MasteryProjection,
  MasteryState,
} from "@lemma/contracts";
import { graphApi, masteryApi } from "../api";
import { formatDate } from "../format";
import { navigate, useRoute } from "../router";
import { Card, EmptyState, ErrorBox } from "../ui";

const STATE_LABELS: Record<MasteryState, string> = {
  unknown: "Unknown",
  not_acquired: "Not acquired",
  partial: "Partial",
  acquired: "Acquired",
};

function ProvenanceLabel({ provenance }: { provenance: string | null }) {
  if (provenance === null) return null;
  return <span className="muted small"> · {provenance}</span>;
}

function MasteryBadge({ mastery }: { mastery: MasteryProjection }) {
  return (
    <span
      data-testid="mastery-state"
      className={`badge badge-${mastery.state}`}
    >
      {STATE_LABELS[mastery.state]}
      <ProvenanceLabel provenance={mastery.provenance} />
    </span>
  );
}

function ObservationRow({ observation }: { observation: MasteryObservation }) {
  return (
    <li>
      <span className="row-main">
        <span>
          {observation.provenance} · {observation.reason}
        </span>
        <span className="muted small">
          {STATE_LABELS[observation.toState]}
          {observation.toProvenance
            ? ` (${observation.toProvenance})`
            : ""} · {formatDate(observation.createdAt)}
        </span>
      </span>
    </li>
  );
}

function DomainView({ id }: { id: string }) {
  const [detail, setDetail] = useState<GraphDomainDetail | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let cancelled = false;
    graphApi
      .getDomain(id)
      .then((d) => !cancelled && setDetail(d))
      .catch((err: unknown) => {
        if (!cancelled)
          setError(
            err instanceof Error ? err.message : "Failed to load domain",
          );
      });
    return () => {
      cancelled = true;
    };
  }, [id]);
  if (error) return <ErrorBox message={error} />;
  if (!detail) return <p className="muted">Loading…</p>;
  return (
    <div className="stack">
      <Card title={detail.domain.name}>
        {detail.domain.description && (
          <p className="lede">{detail.domain.description}</p>
        )}
        <p className="muted small">
          {detail.domain.lifecycle} · created{" "}
          {formatDate(detail.domain.createdAt)}
          {detail.parent && (
            <>
              {" "}
              · child of{" "}
              <button
                className="link"
                onClick={() => navigate(`/atlas/domains/${detail.parent!.id}`)}
              >
                {detail.parent.name}
              </button>
            </>
          )}
        </p>
      </Card>
      <Card title="Subdomains">
        {detail.children.length === 0 ? (
          <EmptyState message="No subdomains mapped yet." />
        ) : (
          <ul className="list">
            {detail.children.map((child) => (
              <li key={child.id}>
                <button
                  className="row-link"
                  onClick={() => navigate(`/atlas/domains/${child.id}`)}
                >
                  <span className="row-main">
                    <span>{child.name}</span>
                    <span className="muted small">{child.lifecycle}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </Card>
      <Card title="Concepts">
        {detail.concepts.length === 0 ? (
          <EmptyState message="No concepts mapped in this domain yet — ask about it in a conversation." />
        ) : (
          <ul className="list">
            {detail.concepts.map((concept) => (
              <li key={concept.id}>
                <button
                  className="row-link"
                  onClick={() => navigate(`/atlas/concepts/${concept.id}`)}
                >
                  <span className="row-main">
                    <span>{concept.name}</span>
                    <span className="muted small">{concept.definition}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}

function ConceptView({ id }: { id: string }) {
  const [detail, setDetail] = useState<GraphConceptDetail | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let cancelled = false;
    graphApi
      .getConcept(id)
      .then((d) => !cancelled && setDetail(d))
      .catch((err: unknown) => {
        if (!cancelled)
          setError(
            err instanceof Error ? err.message : "Failed to load concept",
          );
      });
    return () => {
      cancelled = true;
    };
  }, [id]);
  if (error) return <ErrorBox message={error} />;
  if (!detail) return <p className="muted">Loading…</p>;
  return (
    <div className="stack">
      <Card title={detail.concept.name}>
        <p className="lede">{detail.concept.definition}</p>
        {detail.concept.aliases.length > 0 && (
          <p className="muted small">
            Aliases: {detail.concept.aliases.join(", ")}
          </p>
        )}
      </Card>
      <Card title="Found in domains">
        {detail.domains.length === 0 ? (
          <EmptyState message="Not mapped to any domain." />
        ) : (
          <ul className="list">
            {detail.domains.map((domain) => (
              <li key={domain.id}>
                <button
                  className="row-link"
                  onClick={() => navigate(`/atlas/domains/${domain.id}`)}
                >
                  {domain.name}
                </button>
              </li>
            ))}
          </ul>
        )}
      </Card>
      <Card title="Skills">
        {detail.skills.length === 0 ? (
          <EmptyState message="No skills attached yet." />
        ) : (
          <ul className="list">
            {detail.skills.map((skill) => (
              <li key={skill.id}>
                <button
                  className="row-link"
                  onClick={() => navigate(`/atlas/skills/${skill.id}`)}
                >
                  <span className="row-main">
                    <span>{skill.capability}</span>
                    <span className="muted small">{skill.depth}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}

const CORRECTION_STATES: { state: MasteryState; label: string }[] = [
  { state: "not_acquired", label: "I don't have this yet" },
  { state: "partial", label: "Partially" },
  { state: "acquired", label: "I can do this" },
  { state: "unknown", label: "Withdraw my estimate" },
];

function SkillView({ id }: { id: string }) {
  const [detail, setDetail] = useState<GraphSkillDetail | null>(null);
  const [mastery, setMastery] = useState<MasteryProjection | null>(null);
  const [observations, setObservations] = useState<MasteryObservation[]>([]);
  const [error, setError] = useState("");
  const [correctionError, setCorrectionError] = useState("");
  const [correcting, setCorrecting] = useState(false);
  const [note, setNote] = useState("");
  const [reloadKey, setReloadKey] = useState(0);
  // R3: the skill identity the currently loaded data belongs to.
  const loadedIdRef = useRef<string | null>(null);
  // R6b: navigating to another skill invalidates in-flight correction effects.
  // Each skill view gets a fresh sequence number; a correction completion may
  // only touch the view that started it.
  const viewSeqRef = useRef(0);

  useEffect(() => {
    viewSeqRef.current += 1;
  }, [id]);

  useEffect(() => {
    let cancelled = false;
    // R3: navigating to another skill immediately drops the previous skill's
    // data, so a stale response can never authorize a correction against it.
    loadedIdRef.current = null;
    setDetail(null);
    setMastery(null);
    setObservations([]);
    setError("");
    setCorrectionError("");
    setNote("");
    setCorrecting(false);
    Promise.all([
      graphApi.getSkill(id),
      masteryApi.get(id),
      masteryApi.observations(id),
    ])
      .then(([d, m, o]) => {
        if (cancelled) return;
        loadedIdRef.current = id;
        setDetail(d);
        setMastery(m);
        setObservations(o.observations);
      })
      .catch((err: unknown) => {
        if (!cancelled)
          setError(err instanceof Error ? err.message : "Failed to load skill");
      });
    return () => {
      cancelled = true;
    };
  }, [id, reloadKey]);

  // R3: a correction is bound to the loaded skill identity AND its mastery
  // revision; while identity is unresolved the mutation is disabled.
  const correctionReady =
    detail !== null &&
    detail.skill.id === id &&
    mastery !== null &&
    !correcting;

  async function correct(state: MasteryState) {
    if (!correctionReady || loadedIdRef.current !== id) return;
    const targetId = id;
    const revision = mastery!.revision;
    const viewSeq = viewSeqRef.current;
    const stillCurrent = () => viewSeqRef.current === viewSeq;
    setCorrecting(true);
    setCorrectionError("");
    try {
      await masteryApi.correct(targetId, {
        estimate: state,
        note: note.trim().length > 0 ? note.trim() : undefined,
        idempotencyKey: crypto.randomUUID(),
        expectedRevision: revision,
      });
      // R6b: a completion that lands after navigating away changes nothing —
      // not the other skill's note, not its reload, not its error state.
      if (!stillCurrent()) return;
      setNote("");
      setReloadKey((k) => k + 1);
    } catch (err) {
      if (!stillCurrent()) return;
      setCorrectionError(
        err instanceof Error ? err.message : "Failed to record the correction",
      );
    } finally {
      if (stillCurrent()) setCorrecting(false);
    }
  }

  if (error) return <ErrorBox message={error} />;
  if (!detail || !mastery) return <p className="muted">Loading…</p>;
  return (
    <div className="stack">
      <Card title={detail.skill.capability}>
        <p className="lede">Criterion: {detail.skill.criterion}</p>
        <p className="muted small">
          Depth: {detail.skill.depth} · {detail.skill.lifecycle}
        </p>
        <p>
          <MasteryBadge mastery={mastery} />
          <span className="muted small">
            {" "}
            · revision {mastery.revision}
            {mastery.lastDemonstratedAt
              ? ` · last demonstrated ${formatDate(mastery.lastDemonstratedAt)}`
              : ""}
          </span>
        </p>
      </Card>

      <Card title="Correct my estimate">
        <p className="muted small">
          An explicit correction is recorded as a declared estimate. It updates
          the current estimate without deleting the evidence history below.
        </p>
        <input
          aria-label="Correction note"
          placeholder="Optional note, e.g. I forgot Bernoulli"
          value={note}
          onChange={(e) => setNote(e.target.value)}
        />
        <div className="actions">
          {CORRECTION_STATES.map(({ state, label }) => (
            <button
              key={state}
              className="secondary"
              disabled={!correctionReady || loadedIdRef.current !== id}
              onClick={() => void correct(state)}
              data-testid={`correct-${state}`}
            >
              {label}
            </button>
          ))}
        </div>
        <ErrorBox message={correctionError} />
      </Card>

      <Card title="Evidence history">
        {observations.length === 0 ? (
          <EmptyState message="No observations recorded for this skill yet." />
        ) : (
          <ul className="list">
            {observations.map((observation) => (
              <ObservationRow key={observation.id} observation={observation} />
            ))}
          </ul>
        )}
      </Card>

      {(detail.prerequisites.length > 0 || detail.dependents.length > 0) && (
        <Card title="Related skills">
          {detail.prerequisites.length > 0 && (
            <>
              <h3 className="muted small">Prerequisites</h3>
              <ul className="list">
                {detail.prerequisites.map((p) => (
                  <li key={p.skillId}>
                    <button
                      className="row-link"
                      onClick={() => navigate(`/atlas/skills/${p.skillId}`)}
                    >
                      <span className="row-main">
                        <span>{p.capability}</span>
                        <span className="muted small">{p.depth}</span>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
          {detail.dependents.length > 0 && (
            <>
              <h3 className="muted small">Unlocks</h3>
              <ul className="list">
                {detail.dependents.map((p) => (
                  <li key={p.skillId}>
                    <button
                      className="row-link"
                      onClick={() => navigate(`/atlas/skills/${p.skillId}`)}
                    >
                      <span className="row-main">
                        <span>{p.capability}</span>
                        <span className="muted small">{p.depth}</span>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
        </Card>
      )}

      <Card title="Concepts">
        <ul className="list">
          {detail.concepts.map((concept) => (
            <li key={concept.id}>
              <button
                className="row-link"
                onClick={() => navigate(`/atlas/concepts/${concept.id}`)}
              >
                {concept.name}
              </button>
            </li>
          ))}
        </ul>
      </Card>
    </div>
  );
}

export function AtlasPage() {
  const { segments } = useRoute();
  const [kind, setKind] = useState<GraphSearchKind>("domain");
  const [q, setQ] = useState("");
  const [results, setResults] = useState<GraphSearchCandidate[]>([]);
  const [domains, setDomains] = useState<
    {
      id: string;
      name: string;
      lifecycle: string;
      description: string | null;
    }[]
  >([]);
  const [error, setError] = useState("");

  const section = segments[1];
  const id = segments[2];

  useEffect(() => {
    if (section !== undefined) return;
    let cancelled = false;
    graphApi
      .listDomains({ limit: 100 })
      .then((page) => {
        if (!cancelled) setDomains(page.domains);
      })
      .catch((err: unknown) => {
        if (!cancelled)
          setError(
            err instanceof Error ? err.message : "Failed to load domains",
          );
      });
    return () => {
      cancelled = true;
    };
  }, [section]);

  async function search() {
    const query = q.trim();
    if (query.length === 0) return;
    try {
      const page = await graphApi.search(kind, query);
      setResults(page.candidates);
      setError("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Search failed");
    }
  }

  if (section === "domains" && id) return <DomainView id={id} />;
  if (section === "concepts" && id) return <ConceptView id={id} />;
  if (section === "skills" && id) return <SkillView id={id} />;

  return (
    <div className="stack">
      <Card title="Search your map">
        <div className="actions">
          <select
            aria-label="Search kind"
            value={kind}
            onChange={(e) => setKind(e.target.value as GraphSearchKind)}
          >
            <option value="domain">Domains</option>
            <option value="concept">Concepts</option>
            <option value="skill">Skills</option>
          </select>
          <input
            aria-label="Search"
            placeholder="e.g. Bernoulli, Fourier…"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void search();
            }}
          />
          <button
            onClick={() => void search()}
            data-testid="atlas-search-button"
          >
            Search
          </button>
        </div>
        <ErrorBox message={error} />
        {results.length > 0 && (
          <ul className="list" data-testid="atlas-search-results">
            {results.map((candidate, index) => (
              <li key={index}>
                {candidate.kind === "domain" && (
                  <button
                    className="row-link"
                    onClick={() =>
                      navigate(`/atlas/domains/${candidate.domain.id}`)
                    }
                  >
                    <span className="row-main">
                      <span>{candidate.domain.name}</span>
                      <span className="muted small">
                        domain · {candidate.match}
                      </span>
                    </span>
                  </button>
                )}
                {candidate.kind === "concept" && (
                  <button
                    className="row-link"
                    onClick={() =>
                      navigate(`/atlas/concepts/${candidate.concept.id}`)
                    }
                  >
                    <span className="row-main">
                      <span>{candidate.concept.name}</span>
                      <span className="muted small">
                        concept · {candidate.match}
                      </span>
                    </span>
                  </button>
                )}
                {candidate.kind === "skill" && (
                  <button
                    className="row-link"
                    onClick={() =>
                      navigate(`/atlas/skills/${candidate.skill.id}`)
                    }
                  >
                    <span className="row-main">
                      <span>{candidate.skill.capability}</span>
                      <span className="muted small">
                        skill · {candidate.skill.depth} · {candidate.match}
                      </span>
                    </span>
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card title="Domains">
        {domains.length === 0 ? (
          <EmptyState message="No domains yet — tell the agent what you want to learn and it will start a map." />
        ) : (
          <ul className="list" data-testid="atlas-domains">
            {domains.map((domain) => (
              <li key={domain.id}>
                <button
                  className="row-link"
                  onClick={() => navigate(`/atlas/domains/${domain.id}`)}
                >
                  <span className="row-main">
                    <span>{domain.name}</span>
                    <span className="muted small">
                      {domain.description ?? domain.lifecycle}
                    </span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
