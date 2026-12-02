import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { ArrowRight, Box, CircleDot, GitBranch, GitMerge, ListFilter, Target } from 'lucide-react';
import type { AssistantRequestItem, ProjectActivityEntry, WorkspaceSnapshot } from '../../domain/models';
import { uiStateCopy } from '../../presentation/user-copy';
import { AssignmentPlan, assignmentActivityCopy, currentAssignmentActivity, requestInFlight } from './AssignmentPlan';
import { EvidenceList, WorkEvidence } from './WorkEvidence';
import { buildVisualPlan, lanes, planNeighborhood, recordNodeId, type PlanEdge, type PlanNode } from './visual-plan-model';
import './visual-plan-map.css';

type Locale = 'ja' | 'en';
type StatusCopy = { ja: string; en: string; tone?: string };

const laneLabels = {
  plan: { ja: '構想と計画', en: 'Goals & plans', icon: Target },
  trial: { ja: '試した案', en: 'Trials', icon: GitBranch },
  decision: { ja: '採用と見直し', en: 'Decisions', icon: GitMerge },
  progress: { ja: '実装と確認', en: 'Work & verification', icon: Box },
};

const statuses: Record<string, StatusCopy> = {
  idea: { ja: '構想', en: 'Idea' },
  draft: { ja: '依頼の下書き', en: 'Draft request' },
  proposal: { ja: '担当案あり', en: 'Proposal ready' },
  proposed_step: { ja: '未着手の工程案', en: 'Proposed step' },
  request_received: { ja: '依頼受付済み', en: 'Request received' },
  planning: { ja: '担当案を作成中', en: 'Planning', tone: 'active' },
  preparing: { ja: '着手準備中', en: 'Preparing', tone: 'active' },
  working: { ja: '進行中', en: 'Working', tone: 'active' },
  turn_started: { ja: '開始済み', en: 'Started', tone: 'active' },
  in_progress: { ja: '進行中', en: 'In progress', tone: 'active' },
  revising: { ja: '修正中', en: 'Revising', tone: 'active' },
  reviewing: { ja: '確認待ち', en: 'Under review', tone: 'pending' },
  report_ready: { ja: '報告あり', en: 'Result reported', tone: 'pending' },
  needs_review: { ja: '確認待ち', en: 'Needs review', tone: 'pending' },
  needs_revision: { ja: '見直しが必要', en: 'Needs revision', tone: 'pending' },
  partial: { ja: '一部実装', en: 'Partial implementation', tone: 'active' },
  verified: { ja: '確認済み', en: 'Verified', tone: 'verified' },
  completed: { ja: '統括者が確認済み', en: 'Coordinator reviewed', tone: 'verified' },
  accepted: { ja: '成果を受理済み', en: 'Result accepted', tone: 'verified' },
  missing_evidence: { ja: '確認根拠なし', en: 'Verification evidence missing', tone: 'pending' },
  agreed: { ja: '合意済み', en: 'Agreed' },
  superseded: { ja: '置換済み', en: 'Superseded', tone: 'replaced' },
};

const relationLabels = {
  related: { ja: '関連', en: 'Related', color: '#8a96a9', dash: [3, 4] },
  adopts: { ja: '採用', en: 'Adoption', color: '#087e65', dash: [] },
  supersedes: { ja: '置換', en: 'Replacement', color: '#b35a31', dash: [6, 4] },
  contains: { ja: '依頼と工程', en: 'Request & step', color: '#6672a2', dash: [] },
  requires: { ja: '前提となる工程', en: 'Prerequisite', color: '#744bb1', dash: [] },
};

const NODE_LIMIT = 24;
const PICKER_LIMIT = 60;

function nodeStatus(node: PlanNode, verified: boolean) {
  const phase = (status?: string) => status === 'reviewing' ? 'review' : status === 'revising' ? 'revision' : 'work';
  const copyFor = (activity: ReturnType<typeof currentAssignmentActivity>, state: ReturnType<typeof phase> | 'plan') => activity && ({
    ja: assignmentActivityCopy(activity, state, true), en: assignmentActivityCopy(activity, state, false),
    tone: activity === 'running' ? 'active' : 'pending',
  });
  if (node.kind === 'step' && node.evidence && ['queued', 'preparing', 'working', 'revising', 'reviewing', 'unknown'].includes(node.evidence.status)) {
    const step = node.evidence;
    const activity = step.activity ?? (['queued', 'preparing'].includes(step.status) ? 'queued' : 'unconfirmed');
    return copyFor(currentAssignmentActivity(activity, verified), step.activityOwner === 'coordinator' ? 'review' : phase(step.status));
  }
  if ((node.kind === 'request' || node.kind === 'task') && node.request && requestInFlight(node.request)) {
    const { planning, execution } = node.request;
    const inFlight = execution?.stepProgress?.steps.filter(step =>
      ['queued', 'preparing', 'working', 'revising', 'reviewing', 'unknown'].includes(step.status));
    const step = inFlight?.find(step => step.activity === 'running') ?? inFlight?.find(step => step.activity && step.activity !== 'queued');
    const activity = step?.activity ?? execution?.activity ?? (!execution ? planning?.activity : undefined)
      ?? (['working', 'reviewing', 'revising', 'unknown'].includes(execution?.state ?? node.status ?? '') ? 'unconfirmed' : 'queued');
    return copyFor(currentAssignmentActivity(activity, verified),
      step?.activityOwner === 'coordinator' || execution?.activityOwner === 'coordinator' ? 'review'
        : execution ? phase(step?.status ?? execution.state) : planning?.state === 'ready' && !planning.activity ? 'work' : 'plan');
  }
  const state = node.status;
  const copy = state && statuses[state];
  return copy || (state ? { ja: uiStateCopy(state, 'ja'), en: uiStateCopy(state, 'en') } : undefined);
}

function BranchDiagram({ nodes, edges, selected, superseded, locale, verified, onSelect }: {
  nodes: PlanNode[]; edges: PlanEdge[]; selected: string; superseded: ReadonlySet<string>; locale: Locale; verified: boolean; onSelect(id: string): void;
}) {
  const diagram = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const nodeRefs = useRef(new Map<string, HTMLButtonElement>());
  useLayoutEffect(() => {
    if (typeof CanvasRenderingContext2D === 'undefined') return;
    const area = diagram.current;
    const layer = canvas.current;
    const context = layer?.getContext('2d');
    if (!area || !layer || !context) return;
    const draw = () => {
      const areaBounds = area.getBoundingClientRect();
      const scale = Math.min(window.devicePixelRatio || 1, 2);
      layer.width = Math.ceil(areaBounds.width * scale);
      layer.height = Math.ceil(areaBounds.height * scale);
      context.scale(scale, scale);
      const bounds = new Map([...nodeRefs.current].map(([id, node]) => [id, node.getBoundingClientRect()]));
      const laneOrder = [...new Set(nodes.map(node => node.lane))].sort((left, right) => lanes.indexOf(left) - lanes.indexOf(right));
      const nodeLane = new Map(nodes.map(node => [node.id, laneOrder.indexOf(node.lane)]));
      const bottom = Math.max(0, ...Array.from(bounds.values(), rect => rect.bottom - areaBounds.top));
      let crossLane = 0;
      for (const edge of edges) {
        const from = bounds.get(edge.from);
        const to = bounds.get(edge.to);
        if (!from || !to) continue;
        const sameLane = Math.abs(from.left - to.left) < 1;
        const forward = from.left <= to.left;
        const x1 = (forward ? from.right : from.left) - areaBounds.left;
        const x2 = (sameLane ? to.right : forward ? to.left : to.right) - areaBounds.left;
        const y1 = from.top + from.height / 2 - areaBounds.top;
        const y2 = to.top + to.height / 2 - areaBounds.top;
        const curve = sameLane ? 18 : Math.max(16, Math.min(Math.abs(x2 - x1) / 3, 60));
        const offset = forward ? curve : -curve;
        const relation = relationLabels[edge.kind];
        const endOffset = sameLane ? curve : -offset;
        context.strokeStyle = relation.color;
        context.lineWidth = edge.kind === 'related' ? 1.25 : 1.75;
        context.setLineDash(relation.dash);
        context.beginPath();
        context.moveTo(x1, y1);
        if (Math.abs(nodeLane.get(edge.from)! - nodeLane.get(edge.to)!) > 1) {
          // Routes that skip a lane use the gutter below the cards, so a line
          // never appears to run through an unrelated intermediate card.
          const gutter = bottom + 12 + (crossLane++ % 5) * 6;
          context.lineJoin = 'round';
          context.lineTo(x1 + Math.sign(offset) * 10, y1);
          context.lineTo(x1 + Math.sign(offset) * 10, gutter);
          context.lineTo(x2 + Math.sign(endOffset) * 10, gutter);
          context.lineTo(x2 + Math.sign(endOffset) * 10, y2);
          context.lineTo(x2, y2);
        } else {
          context.bezierCurveTo(x1 + offset, y1, x2 + endOffset, y2, x2, y2);
        }
        context.stroke();
        if (edge.kind !== 'related') {
          const tail = x2 + Math.sign(endOffset) * 5;
          context.setLineDash([]);
          context.beginPath();
          context.moveTo(tail, y2 - 3);
          context.lineTo(x2, y2);
          context.lineTo(tail, y2 + 3);
          context.stroke();
        }
      }
    };
    draw();
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(draw) : null;
    observer?.observe(area);
    for (const node of nodeRefs.current.values()) observer?.observe(node);
    return () => observer?.disconnect();
  }, [edges, nodes]);

  return <div className="visual-plan-scroll" tabIndex={0} role="region" aria-label={locale === 'ja' ? '計画のつながり' : 'Plan relationships'}>
    <div className="visual-plan-diagram" ref={diagram} style={{ '--plan-lanes': new Set(nodes.map(node => node.lane)).size } as CSSProperties}>
      <canvas ref={canvas} aria-hidden="true" />
      {lanes.map(lane => {
        const entries = nodes.filter(node => node.lane === lane);
        if (!entries.length) return null;
        const { icon: Icon } = laneLabels[lane];
        return <section className="visual-plan-lane" key={lane} aria-label={laneLabels[lane][locale]}>
          <h3><Icon aria-hidden="true" />{laneLabels[lane][locale]}</h3>
          <ul>{entries.map(node => {
            const status = nodeStatus(node, verified);
            const replaced = superseded.has(node.id);
            return <li key={node.id}>
              <button type="button" className="visual-plan-node" aria-pressed={node.id === selected} title={node.title}
                data-tone={replaced ? 'replaced' : status?.tone}
                ref={element => { if (element) nodeRefs.current.set(node.id, element); else nodeRefs.current.delete(node.id); }}
                onClick={() => onSelect(node.id)}>
                <strong>{node.title}</strong>
                {(status || replaced) && <span><CircleDot aria-hidden="true" />{[status?.[locale], replaced && statuses.superseded[locale]].filter(Boolean).join(' · ')}</span>}
              </button>
            </li>;
          })}</ul>
        </section>;
      })}
    </div>
  </div>;
}

interface Props {
  snapshot: WorkspaceSnapshot;
  requests: AssistantRequestItem[];
  requestsVerified: boolean;
  locale: Locale;
  recordTarget?: { id: string };
  visible: boolean;
  renderRecord(record: ProjectActivityEntry, selectRecord: (id: string) => void): ReactNode;
  onFindFile?(path: string): void;
  onOpenConversation?(agentId: string, source: string): void;
}

export function VisualPlanMap({ snapshot, requests, requestsVerified, locale, recordTarget, visible, renderRecord, onFindFile, onOpenConversation }: Props) {
  const ja = locale === 'ja';
  const activities = snapshot.projectMap?.activities;
  const plan = useMemo(() => buildVisualPlan(activities ?? [], requests, snapshot.tasks), [activities, requests, snapshot.tasks]);
  const [center, setCenter] = useState(() => recordTarget ? recordNodeId(recordTarget.id) : '');
  const [selection, setSelection] = useState(center);
  const [query, setQuery] = useState('');
  const inspector = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!recordTarget) return;
    const id = recordNodeId(recordTarget.id);
    setCenter(id);
    setSelection(id);
  }, [recordTarget]);
  useEffect(() => {
    if (!visible || !recordTarget || selection !== recordNodeId(recordTarget.id)) return;
    inspector.current?.focus({ preventScroll: true });
    inspector.current?.scrollIntoView?.({ block: 'nearest' });
  }, [recordTarget, selection, visible]);
  const focus = plan.nodes.has(center) ? center : plan.defaultId;
  const missingTarget = Boolean(recordTarget && center && !plan.nodes.has(center));
  const neighborhood = useMemo(() => focus ? planNeighborhood(plan, focus, NODE_LIMIT) : null, [plan, focus]);
  const selected = neighborhood?.nodes.find(node => node.id === selection) ?? neighborhood?.nodes[0];
  const focusNode = (id: string) => {
    if (!plan.nodes.has(id)) return;
    setCenter(id);
    setSelection(id);
  };
  const inspect = (id: string) => {
    if (neighborhood?.nodes.some(node => node.id === id)) setSelection(id);
    else focusNode(id);
  };
  const selectNode = (id: string) => {
    inspect(id);
    if (window.matchMedia?.('(max-width: 960px)').matches) inspector.current?.scrollIntoView?.({ block: 'start' });
  };
  const picker = useMemo(() => {
    const term = query.trim().toLocaleLowerCase(locale);
    return [...plan.nodes.values()].filter(node => !term || node.title.toLocaleLowerCase(locale).includes(term));
  }, [plan, query, locale]);

  if (!neighborhood || !selected) {
    return <p className="visual-plan-empty">{ja ? '保存された計画や作業がまだありません。会話で計画を残すと、ここから関連する記録をたどれます。'
      : 'No saved plans or work yet. Save a plan from a conversation to follow its related records here.'}</p>;
  }

  const dense = neighborhood.edges.length > 48;
  const visibleEdges = dense ? neighborhood.edges.filter(edge => edge.from === selected.id || edge.to === selected.id) : neighborhood.edges;
  const visibleKinds = new Set(visibleEdges.map(edge => edge.kind));
  const status = nodeStatus(selected, requestsVerified)?.[locale];
  const selectedEdges = plan.neighbors.get(selected.id) ?? [];

  return <div className="visual-plan-layout">
    <section className="visual-plan-main" aria-labelledby="visual-plan-title">
      <header className="visual-plan-heading">
        <div><h2 id="visual-plan-title">{ja ? '計画マップ' : 'Plan map'}</h2>
          {missingTarget && <p role="status">{ja ? '指定された記録は現在の一覧にありません。' : 'The referenced record is absent from the current snapshot.'}</p>}</div>
        <div className="visual-plan-picker">
          <label><ListFilter aria-hidden="true" /><span className="sr-only">{ja ? '記録名で絞り込む' : 'Filter by record name'}</span>
            <input type="search" value={query} onChange={event => setQuery(event.target.value)}
              placeholder={ja ? '記録名で絞り込む' : 'Filter by record name'} />
          </label>
          <select aria-label={ja ? '中心にする記録' : 'Center on record'} value={picker.slice(0, PICKER_LIMIT).some(node => node.id === focus) ? focus : ''}
            onChange={event => focusNode(event.target.value)}>
            <option value="" disabled>{picker.length ? (ja ? '記録を選ぶ' : 'Choose a record') : (ja ? '一致する記録がありません' : 'No matching records')}</option>
            {picker.slice(0, PICKER_LIMIT).map(node => <option value={node.id} key={node.id}>{node.title} · {plan.superseded.has(node.id)
              ? statuses.superseded[locale] : nodeStatus(node, requestsVerified)?.[locale] ?? laneLabels[node.lane][locale]}</option>)}
          </select>
          {picker.length > PICKER_LIMIT && <small>{ja ? '記録名で絞り込むと、さらに探せます。' : 'Filter by name to find more records.'}</small>}
        </div>
      </header>
      {visibleKinds.size > 0 && <ul className="visual-plan-legend" aria-label={ja ? '線の意味' : 'Relationship legend'}>
        {Object.entries(relationLabels).filter(([kind]) => visibleKinds.has(kind as PlanEdge['kind'])).map(([kind, label]) => (
          <li key={kind}><i style={{ borderColor: label.color, borderTopStyle: label.dash.length ? 'dashed' : 'solid' }} />{label[locale]}</li>
        ))}
      </ul>}
      {dense && <p className="visual-plan-scope">{ja ? '選択した記録につながる線を表示しています。' : 'Showing lines for the selected record.'}</p>}
      <BranchDiagram nodes={neighborhood.nodes} edges={visibleEdges} selected={selected.id} superseded={plan.superseded}
        locale={locale} verified={requestsVerified} onSelect={selectNode} />
      {neighborhood.total > NODE_LIMIT && <p className="visual-plan-scope">{ja
        ? `関連 ${neighborhood.total} 件のうち近い ${NODE_LIMIT} 件を表示。詳細から別の記録を中心にできます。`
        : `Showing the nearest ${NODE_LIMIT} of ${neighborhood.total} linked records. Recenter from the details to keep exploring.`}</p>}
    </section>
    <aside ref={inspector} tabIndex={-1} className="visual-plan-inspector" aria-label={ja ? '選択した記録' : 'Selected record'}>
      <header><h2>{ja ? '記録の詳細' : 'Record details'}</h2>
        {selected.id !== focus && <button type="button" onClick={() => focusNode(selected.id)}>{ja ? 'この記録を中心に' : 'Center here'}</button>}
      </header>
      {selected.kind === 'record'
        ? renderRecord(selected.record, id => inspect(recordNodeId(id)))
        : <article className="visual-plan-work-detail">
          {status && <p className="visual-plan-work-status">{status}</p>}
          <h3>{selected.title}</h3>
          {selected.kind === 'request' && <>
            {selected.request.scope && <p>{selected.request.scope}</p>}
            {selected.request.decisions && <p>{selected.request.decisions}</p>}
            {selected.request.planning?.requestRevision === selected.request.revision && <AssignmentPlan item={selected.request} ja={ja} onOpenArtifact={onFindFile} verified={requestsVerified} />}
            {selected.request.execution && selected.request.planning?.requestRevision !== selected.request.revision &&
              <WorkEvidence work={selected.request.execution} ja={ja} onOpenArtifact={onFindFile} />}
            {onOpenConversation && selected.request.sourceMessageId && <button type="button"
              onClick={() => onOpenConversation('p3-assistant', selected.request.sourceMessageId)}>{ja ? '元の会話を開く' : 'Open source conversation'}</button>}
          </>}
          {selected.kind === 'step' && <>
            {selected.description && <p>{selected.description}</p>}
            {selected.evidence?.result && <p>{selected.evidence.result}</p>}
            {selected.evidence?.evidence && <EvidenceList ja={ja} onOpenArtifact={onFindFile} evidence={selected.evidence.evidence} />}
          </>}
          {selected.kind === 'task' && selected.task.progressSummary && <p>{selected.task.progressSummary}</p>}
        </article>}
      {selected.kind !== 'record' && selectedEdges.length > 0 && <ul className="visual-plan-work-links">
        {selectedEdges.map(edge => {
          const next = plan.nodes.get(edge.from === selected.id ? edge.to : edge.from);
          return next && <li key={JSON.stringify(edge)}><button type="button" onClick={() => inspect(next.id)}>
            <ArrowRight aria-hidden="true" />{next.title}<small>{relationLabels[edge.kind][locale]}</small>
          </button></li>;
        })}
      </ul>}
    </aside>
  </div>;
}
