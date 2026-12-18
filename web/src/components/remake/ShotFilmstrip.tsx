import { useEffect, useRef, useState } from 'react';
import AlertTriangle from 'open-design-ui/icons/alert-line';
import ChevronDown from 'open-design-ui/icons/arrow-down-s-line';
import ChevronUp from 'open-design-ui/icons/arrow-up-s-line';
import ImagePlus from 'open-design-ui/icons/image-add-line';
import PenLine from 'open-design-ui/icons/edit-line';
import Play from 'open-design-ui/icons/play-line';
import RefreshCw from 'open-design-ui/icons/refresh-line';
import Wand2 from 'open-design-ui/icons/magic-line';
import { Button } from 'open-design-ui/button';
import type { RemakeSession, RemakeShotPatch, RemakeShotState } from '@shared/remake-types';
import { formatCopy, formatTimecode, withMediaKey } from '../../api/remake';
import { useI18n } from '../../store/useI18n';
import './remake.css';

type ShotTone = 'idle' | 'running' | 'ready' | 'done' | 'error' | 'kept';

type DotTone = 'success' | 'ready' | 'warning' | 'danger' | 'running' | 'kept';

function shotTone(shot: RemakeShotState): ShotTone {
  if (shot.keepOriginal) return 'kept';
  if (
    shot.keyframeStatus === 'running' ||
    shot.videoStatus === 'running' ||
    shot.ttsStatus === 'running'
  ) {
    return 'running';
  }
  if (
    shot.keyframeStatus === 'error' ||
    shot.videoStatus === 'error' ||
    shot.ttsStatus === 'error' ||
    shot.error
  ) {
    return 'error';
  }
  if (shot.cloneVideoUrl) return 'done';
  if (shot.cloneFrameUrl) return 'ready';
  return 'idle';
}

const DOT_TONES: Record<ShotTone, DotTone | undefined> = {
  idle: undefined,
  running: 'running',
  ready: 'ready',
  done: 'success',
  error: 'danger',
  kept: 'kept',
};

type StripDict = ReturnType<typeof useI18n>['remake']['shots'];

function statusLabel(shots: StripDict, tone: ShotTone): string {
  switch (tone) {
    case 'running':
      return shots.statusRunning;
    case 'ready':
      return shots.statusFrameReady;
    case 'done':
      return shots.statusDone;
    case 'error':
      return shots.statusError;
    case 'kept':
      return shots.statusKept;
    default:
      return shots.statusIdle;
  }
}

function shotErrorText(shot: RemakeShotState, errors: Record<string, string>): string | null {
  if (!shot.error) return null;
  const coded = shot.errorCode ? errors[shot.errorCode] : undefined;
  return coded ? `${coded} · ${shot.error}` : shot.error;
}

function Thumb({
  url,
  state,
  empty,
}: {
  url: string | undefined;
  state?: 'running' | 'kept';
  empty: 'frame' | 'error' | 'none';
}) {
  return (
    <span className="rmk-thumb" data-state={state}>
      {url ? (
        <img src={url} alt="" loading="lazy" />
      ) : state === 'running' ? null : empty === 'error' ? (
        <AlertTriangle size={14} aria-hidden="true" />
      ) : empty === 'frame' ? (
        <ImagePlus size={14} aria-hidden="true" />
      ) : null}
    </span>
  );
}

function ShotPair({ shot, revision }: { shot: RemakeShotState; revision: number }) {
  const tone = shotTone(shot);
  const cloneState = shot.keepOriginal ? 'kept' : tone === 'running' ? 'running' : undefined;
  const cloneEmpty = tone === 'error' ? 'error' : 'frame';
  return (
    <span className="rmk-pair">
      <Thumb url={withMediaKey(shot.origFrameUrl, revision)} state={shot.keepOriginal ? 'kept' : undefined} empty="none" />
      <Thumb url={withMediaKey(shot.cloneFrameUrl, revision)} state={cloneState} empty={cloneEmpty} />
    </span>
  );
}

function InlineTextEdit({
  label,
  value,
  emptyHint,
  disabled,
  onSave,
}: {
  label: string;
  value: string;
  emptyHint: string;
  disabled: boolean;
  onSave: (next: string) => Promise<boolean>;
}) {
  const t = useI18n();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!editing) setDraft(value);
  }, [value, editing]);

  if (editing) {
    return (
      <div className="rmk-script">
        <span className="rmk-script-label">{label}</span>
        <div className="rmk-inline-edit">
          <textarea
            autoFocus
            value={draft}
            maxLength={600}
            disabled={saving}
            aria-label={label}
            onChange={(event) => setDraft(event.target.value)}
          />
          <div className="rmk-inline-actions">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={saving}
              onClick={() => {
                setEditing(false);
                setDraft(value);
              }}
            >
              {t.remake.shots.cancel}
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              loading={saving}
              disabled={draft.trim() === value.trim()}
              onClick={() => {
                setSaving(true);
                void onSave(draft.trim()).then((ok) => {
                  setSaving(false);
                  if (ok) setEditing(false);
                });
              }}
            >
              {t.remake.shots.save}
            </Button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="rmk-script">
      <span className="rmk-script-label">{label}</span>
      <Button
        type="button"
        variant="plain"
        className="rmk-inline"
        data-empty={!value.trim()}
        disabled={disabled}
        onClick={() => {
          setDraft(value);
          setEditing(true);
        }}
      >
        {value.trim() || emptyHint}
      </Button>
    </div>
  );
}

interface ShotBodyProps {
  session: RemakeSession;
  shot: RemakeShotState;
  index: number;
  busy: boolean;
  onPatchShot: (index: number, patch: RemakeShotPatch) => Promise<boolean>;
  onGenerateFrame: (index: number, force?: boolean) => void;
  onAudition: (index: number) => void;
}

function ShotMain({ session, shot, index, busy, onPatchShot }: ShotBodyProps) {
  const t = useI18n();
  const d = t.remake.shots;
  const tone = shotTone(shot);
  const errorText = shotErrorText(shot, t.remake.errors as Record<string, string>);
  return (
    <div className="rmk-detail-main">
      <div className="rmk-detail-head">
        <span className="rmk-detail-no">#{index + 1}</span>
        <span className="rmk-status" data-tone={tone === 'error' ? 'danger' : undefined}>
          <span className="rmk-dot" data-tone={DOT_TONES[tone]} aria-hidden="true" />
          {statusLabel(d, tone)}
        </span>
        <span className="rmk-shot-time">{formatTimecode(shot.startSec, shot.endSec)}</span>
      </div>
      {errorText && (
        <p className="rmk-note" data-tone="danger" role="alert">
          {errorText}
        </p>
      )}
      <InlineTextEdit
        key={`${session.projectId}-${index}-beat`}
        label={d.beat}
        value={shot.beatSummary}
        emptyHint={d.beatEmpty}
        disabled={busy}
        onSave={(next) => onPatchShot(index, { beatSummary: next })}
      />
      {(session.mode === 'rewrite_story' || shot.dialogue.trim()) && (
        <InlineTextEdit
          key={`${session.projectId}-${index}-dialogue`}
          label={d.dialogue}
          value={shot.dialogue}
          emptyHint={d.dialogueEmpty}
          disabled={busy}
          onSave={(next) => onPatchShot(index, { dialogue: next })}
        />
      )}
    </div>
  );
}

function ShotActions({ shot, index, busy, onPatchShot, onGenerateFrame, onAudition }: ShotBodyProps) {
  const t = useI18n();
  const d = t.remake.shots;
  const tone = shotTone(shot);
  return (
    <div className="rmk-detail-actions">
      {!shot.keepOriginal && (
        <Button
          type="button"
          variant="secondary"
          size="sm"
          icon={<RefreshCw size={12} aria-hidden="true" />}
          disabled={busy || tone === 'running'}
          onClick={() => {
            if (tone === 'error' && shot.keyframeStatus !== 'error' && shot.cloneFrameUrl) {
              onAudition(index);
              return;
            }
            onGenerateFrame(index, Boolean(shot.cloneFrameUrl) || shot.keyframeStatus === 'error');
          }}
          data-testid={`remake-shot-reroll-${index}`}
        >
          {tone === 'error' ? d.retry : d.reroll}
        </Button>
      )}
      {!shot.keepOriginal && (
        <Button
          type="button"
          variant="secondary"
          size="sm"
          icon={<Play size={12} aria-hidden="true" />}
          disabled={busy || !shot.cloneFrameUrl || tone === 'running'}
          onClick={() => onAudition(index)}
          data-testid={`remake-shot-audition-${index}`}
        >
          {d.audition}
        </Button>
      )}
      <Button
        type="button"
        variant="plain"
        role="switch"
        aria-checked={shot.keepOriginal}
        className="rmk-switch"
        title={d.keepOriginalHint}
        disabled={busy}
        onClick={() => void onPatchShot(index, { keepOriginal: !shot.keepOriginal })}
        data-testid={`remake-shot-keep-${index}`}
      >
        <span className="rmk-switch-track" aria-hidden="true" />
        {d.keepOriginal}
      </Button>
    </div>
  );
}

export interface ShotFilmstripProps {
  session: RemakeSession;
  selectedIndex: number;
  busy: boolean;
  onSelect: (index: number) => void;
  onPatchShot: (index: number, patch: RemakeShotPatch) => Promise<boolean>;
  onGenerateFrame: (index: number, force?: boolean) => void;
  onAudition: (index: number) => void;
  onRewrite: (premise: string) => Promise<boolean>;
}

export function ShotFilmstrip({
  session,
  selectedIndex,
  busy,
  onSelect,
  onPatchShot,
  onGenerateFrame,
  onAudition,
  onRewrite,
}: ShotFilmstripProps) {
  const t = useI18n();
  const d = t.remake.shots;
  const shots = session.shots;
  const [expanded, setExpanded] = useState(false);
  const [premise, setPremise] = useState(session.storyPremise);
  const [rewriting, setRewriting] = useState(false);
  const serverPremiseRef = useRef(session.storyPremise);

  useEffect(() => {
    if (session.storyPremise !== serverPremiseRef.current) {
      serverPremiseRef.current = session.storyPremise;
      setPremise(session.storyPremise);
    }
  }, [session.storyPremise]);

  if (shots.length === 0) return null;

  const kept = shots.filter((shot) => shot.keepOriginal).length;
  const active = shots.length - kept;
  const selected = shots[selectedIndex] ?? null;
  const bodyProps = (shot: RemakeShotState, index: number): ShotBodyProps => ({
    session,
    shot,
    index,
    busy,
    onPatchShot,
    onGenerateFrame,
    onAudition,
  });

  return (
    <section className="rmk-shots" aria-label={d.title} data-testid="remake-filmstrip">
      <div className="rmk-shots-head">
        <div className="rmk-shots-heading">
          <h2 className="rmk-section-title">{d.title}</h2>
          <span className="rmk-section-sub">{formatCopy(d.summary, { active, kept })}</span>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          icon={
            expanded ? (
              <ChevronUp size={13} aria-hidden="true" />
            ) : (
              <ChevronDown size={13} aria-hidden="true" />
            )
          }
          onClick={() => setExpanded((value) => !value)}
          data-testid="remake-shots-toggle"
        >
          {expanded ? d.collapse : d.expand}
        </Button>
      </div>

      {session.mode === 'rewrite_story' && (
        <div className="rmk-rewrite">
          <div className="rmk-rewrite-row">
            <label className="rmk-field rmk-rewrite-field">
              <PenLine size={14} aria-hidden="true" />
              <input
                type="text"
                value={premise}
                maxLength={300}
                placeholder={d.premisePlaceholder}
                aria-label={d.premiseLabel}
                disabled={busy || rewriting}
                onChange={(event) => setPremise(event.target.value)}
                data-testid="remake-rewrite-premise"
              />
            </label>
            <Button
              type="button"
              variant="secondary"
              size="md"
              loading={rewriting}
              disabled={!premise.trim() || busy}
              icon={<Wand2 size={13} aria-hidden="true" />}
              onClick={() => {
                setRewriting(true);
                void onRewrite(premise.trim()).finally(() => setRewriting(false));
              }}
              data-testid="remake-rewrite-all"
            >
              {d.rewriteAll}
            </Button>
          </div>
          {session.rewriteSource && (
            <p className="rmk-note" data-tone={session.rewriteSource === 'llm' ? 'success' : 'warning'}>
              <span
                className="rmk-dot"
                data-tone={session.rewriteSource === 'llm' ? 'success' : 'warning'}
                aria-hidden="true"
              />
              {session.rewriteSource === 'llm' ? d.rewriteLlm : d.rewriteTemplate}
            </p>
          )}
        </div>
      )}

      {expanded ? (
        <div className="rmk-table" data-ratio={session.aspectRatio}>
          {shots.map((shot, index) => (
            <div key={index} className="rmk-table-row" aria-current={index === selectedIndex}>
              <Button
                type="button"
                variant="plain"
                className="rmk-table-pick"
                aria-label={formatCopy(d.select, { n: index + 1 })}
                onClick={() => onSelect(index)}
              >
                <ShotPair shot={shot} revision={session.revision} />
              </Button>
              <ShotMain {...bodyProps(shot, index)} />
              <ShotActions {...bodyProps(shot, index)} />
            </div>
          ))}
        </div>
      ) : (
        <>
          <div className="rmk-strip" data-ratio={session.aspectRatio} role="list">
            {shots.map((shot, index) => {
              const tone = shotTone(shot);
              return (
                <Button
                  key={index}
                  type="button"
                  variant="plain"
                  className="rmk-shot"
                  role="listitem"
                  aria-current={index === selectedIndex}
                  aria-label={formatCopy(d.select, { n: index + 1 })}
                  onClick={() => onSelect(index)}
                  data-testid={`remake-shot-${index}`}
                >
                  <ShotPair shot={shot} revision={session.revision} />
                  <span className="rmk-shot-meta">
                    <span className="rmk-shot-no">#{index + 1}</span>
                    <span className="rmk-dot" data-tone={DOT_TONES[tone]} aria-hidden="true" />
                  </span>
                  <span className="rmk-shot-time">{formatTimecode(shot.startSec, shot.endSec)}</span>
                </Button>
              );
            })}
          </div>
          {selected && (
            <div className="rmk-detail">
              <ShotMain key={`${session.projectId}-${selectedIndex}`} {...bodyProps(selected, selectedIndex)} />
              <ShotActions {...bodyProps(selected, selectedIndex)} />
            </div>
          )}
        </>
      )}
    </section>
  );
}
