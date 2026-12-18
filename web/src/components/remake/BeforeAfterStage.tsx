import { useEffect, useRef, useState, type CSSProperties } from 'react';
import AlertTriangle from 'open-design-ui/icons/alert-line';
import ChevronLeft from 'open-design-ui/icons/arrow-left-s-line';
import ChevronRight from 'open-design-ui/icons/arrow-right-s-line';
import Clapperboard from 'open-design-ui/icons/clapperboard-line';
import Download from 'open-design-ui/icons/download-line';
import Loader2 from 'open-design-ui/icons/loader-4-line';
import MoveHorizontal from 'open-design-ui/icons/arrow-left-right-line';
import Pause from 'open-design-ui/icons/pause-line';
import Play from 'open-design-ui/icons/play-line';
import RefreshCw from 'open-design-ui/icons/refresh-line';
import Volume2 from 'open-design-ui/icons/volume-up-line';
import VolumeX from 'open-design-ui/icons/volume-mute-line';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import { Slider } from 'open-design-ui/slider';
import { Tabs, TabsIndicator, TabsList, TabsTrigger } from 'open-design-ui/tabs';
import type { RemakeSession, RemakeShotState } from '@shared/remake-types';
import { formatClock, formatCopy, formatTimecode, isRemakeJobActive, withMediaKey } from '../../api/remake';
import { useI18n } from '../../store/useI18n';
import './remake.css';

type StageTab = 'compare' | 'sync' | 'final';
type SoundSource = 'original' | 'remake';

const RATIO_VALUES: Record<RemakeSession['aspectRatio'], number> = {
  '9:16': 9 / 16,
  '16:9': 16 / 9,
  '1:1': 1,
};

function ratioStyle(ratio: number): CSSProperties {
  return { '--rmk-ratio': String(ratio) } as CSSProperties;
}

function clampSplit(value: number): number {
  return Math.min(96, Math.max(4, value));
}

function FrameTag({ side, label }: { side: 'left' | 'right'; label: string }) {
  return (
    <span className="rmk-frame-tag" data-side={side}>
      <span className="rmk-media-pill">{label}</span>
    </span>
  );
}

function CompareSlider({
  origUrl,
  cloneUrl,
  ratio,
  label,
  originalLabel,
  remakeLabel,
}: {
  origUrl: string;
  cloneUrl: string;
  ratio: number;
  label: string;
  originalLabel: string;
  remakeLabel: string;
}) {
  const [split, setSplit] = useState(50);
  const ref = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef(false);

  const update = (clientX: number) => {
    const el = ref.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return;
    setSplit(clampSplit(((clientX - rect.left) / rect.width) * 100));
  };

  return (
    <div className="rmk-frame" style={ratioStyle(ratio)} data-testid="remake-compare">
      <div
        ref={ref}
        className="rmk-compare"
        style={{ '--rmk-split': `${split}%` } as CSSProperties}
        onPointerDown={(event) => {
          draggingRef.current = true;
          event.currentTarget.setPointerCapture(event.pointerId);
          update(event.clientX);
        }}
        onPointerMove={(event) => {
          if (draggingRef.current) update(event.clientX);
        }}
        onPointerUp={(event) => {
          draggingRef.current = false;
          if (event.currentTarget.hasPointerCapture(event.pointerId)) {
            event.currentTarget.releasePointerCapture(event.pointerId);
          }
        }}
        onPointerCancel={() => {
          draggingRef.current = false;
        }}
      >
        <img src={origUrl} alt="" draggable={false} />
        <img className="rmk-compare-clone" src={cloneUrl} alt="" draggable={false} />
        <div
          className="rmk-compare-handle"
          role="slider"
          aria-label={label}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(split)}
          tabIndex={0}
          onKeyDown={(event) => {
            const step = event.shiftKey ? 10 : 2;
            if (event.key === 'ArrowLeft') {
              event.preventDefault();
              setSplit((value) => clampSplit(value - step));
            } else if (event.key === 'ArrowRight') {
              event.preventDefault();
              setSplit((value) => clampSplit(value + step));
            } else if (event.key === 'Home') {
              event.preventDefault();
              setSplit(4);
            } else if (event.key === 'End') {
              event.preventDefault();
              setSplit(96);
            }
          }}
        >
          <span className="rmk-compare-knob">
            <MoveHorizontal size={16} aria-hidden="true" />
          </span>
        </div>
      </div>
      <FrameTag side="left" label={originalLabel} />
      <FrameTag side="right" label={remakeLabel} />
    </div>
  );
}

function StageSlot({
  ratio,
  running,
  kept,
  title,
  sub,
  actionLabel,
  actionDisabled,
  onAction,
  testId,
}: {
  ratio: number;
  running?: boolean;
  kept?: boolean;
  title: string;
  sub?: string;
  actionLabel?: string;
  actionDisabled?: boolean;
  onAction?: () => void;
  testId?: string;
}) {
  return (
    <div
      className="rmk-frame rmk-slot"
      style={ratioStyle(ratio)}
      data-state={running ? 'running' : undefined}
      data-testid={testId}
    >
      {kept && <Clapperboard size={20} aria-hidden="true" />}
      <span className="rmk-slot-title">{title}</span>
      {sub && <span className="rmk-slot-sub">{sub}</span>}
      {actionLabel && onAction && (
        <Button
          type="button"
          variant="plain"
          className="rmk-stage-btn"
          disabled={actionDisabled}
          onClick={onAction}
        >
          {actionLabel}
        </Button>
      )}
    </div>
  );
}

interface TransportState {
  playing: boolean;
  time: number;
  duration: number;
  muted: boolean;
  sound: SoundSource;
}

export interface BeforeAfterStageProps {
  session: RemakeSession;
  shotIndex: number;
  busy: boolean;
  onSelectShot: (index: number) => void;
  onGenerateFrame: (index: number, force?: boolean) => void;
  onAudition: (index: number) => void;
}

export function BeforeAfterStage({
  session,
  shotIndex,
  busy,
  onSelectShot,
  onGenerateFrame,
  onAudition,
}: BeforeAfterStageProps) {
  const t = useI18n();
  const s = t.remake.stage;
  const ratio = RATIO_VALUES[session.aspectRatio] ?? RATIO_VALUES['9:16'];
  const shots = session.shots;
  const shot = shots[shotIndex] as RemakeShotState | undefined;

  const [tab, setTab] = useState<StageTab>('compare');
  const [finalTab, setFinalTab] = useState<'new' | 'compare'>('new');
  const [transport, setTransport] = useState<TransportState>({
    playing: false,
    time: 0,
    duration: 0,
    muted: false,
    sound: 'remake',
  });

  const origRef = useRef<HTMLVideoElement | null>(null);
  const cloneRef = useRef<HTMLVideoElement | null>(null);
  const ttsRef = useRef<HTMLAudioElement | null>(null);

  const job = session.job;
  const jobActive = isRemakeJobActive(job);
  const shotBusy = Boolean(jobActive && job?.activeShotIndices.includes(shotIndex));
  const revision = session.revision;

  // A new shot starts with fresh transport state.
  useEffect(() => {
    setTransport((prev) => ({ ...prev, playing: false, time: 0, duration: 0 }));
  }, [shotIndex, session.projectId]);

  const dubStale = Boolean(
    session.mode === 'rewrite_story' &&
      shot &&
      !shot.keepOriginal &&
      shot.dialogue.trim().length > 0 &&
      !shot.ttsAudioUrl &&
      shot.ttsStatus !== 'running',
  );

  useEffect(() => {
    const orig = origRef.current;
    const clone = cloneRef.current;
    if (orig) orig.muted = transport.muted || transport.sound !== 'original';
    if (clone) clone.muted = transport.muted || transport.sound !== 'remake' || dubStale;
  }, [transport.muted, transport.sound, tab, shotIndex, shot?.cloneVideoUrl, dubStale]);

  if (shots.length === 0) {
    const failed = session.status === 'error' && !jobActive;
    const empty = !failed && !jobActive;
    return (
      <div className="rmk-stage" data-testid="remake-stage">
        <div className="rmk-canvas">
          <div className="rmk-canvas-state">
            <span className="rmk-canvas-state-icon">
              {failed ? (
                <AlertTriangle size={20} aria-hidden="true" />
              ) : (
                <Loader2 size={20} className={empty ? undefined : 'otv-spin'} aria-hidden="true" />
              )}
            </span>
            <span className="rmk-canvas-state-title">
              {failed ? s.errorTitle : empty ? s.noShots : s.processingTitle}
            </span>
            <span className="rmk-canvas-state-hint">
              {failed ? s.errorHint : empty ? '' : s.processingHint}
            </span>
          </div>
        </div>
      </div>
    );
  }

  if (!shot) return null;

  const origFrame = withMediaKey(shot.origFrameUrl, revision);
  const cloneFrame = withMediaKey(shot.cloneFrameUrl, revision);
  const origClip = withMediaKey(shot.origClipUrl, revision);
  const cloneVideo = withMediaKey(shot.cloneVideoUrl, revision);
  const ttsAudio = withMediaKey(shot.ttsAudioUrl, revision);

  const frameRunning = shot.keyframeStatus === 'running' || (shotBusy && job?.kind !== 'videos');
  const videoRunning =
    shot.videoStatus === 'running' ||
    shot.ttsStatus === 'running' ||
    (shotBusy && (job?.kind === 'audition' || job?.kind === 'videos' || job?.kind === 'render_full'));

  const seekTo = (next: number) => {
    const orig = origRef.current;
    const clone = cloneRef.current;
    if (orig) orig.currentTime = next;
    if (clone) clone.currentTime = next;
    setTransport((prev) => ({ ...prev, time: next }));
  };

  const togglePlay = () => {
    const orig = origRef.current;
    if (!orig) return;
    if (transport.playing) {
      orig.pause();
      cloneRef.current?.pause();
      setTransport((prev) => ({ ...prev, playing: false }));
      return;
    }
    const clone = cloneRef.current;
    void orig.play().catch(() => undefined);
    if (clone) void clone.play().catch(() => undefined);
    setTransport((prev) => ({ ...prev, playing: true }));
  };

  const syncFromMaster = () => {
    const orig = origRef.current;
    if (!orig) return;
    const clone = cloneRef.current;
    if (clone && Math.abs(clone.currentTime - orig.currentTime) > 0.12) {
      clone.currentTime = orig.currentTime;
    }
    setTransport((prev) => ({ ...prev, time: orig.currentTime }));
  };

  const duration = transport.duration > 0 ? transport.duration : shot.durationSec;
  const soundRemakeLabel = session.mode === 'rewrite_story' ? s.soundDub : s.soundRemake;
  const renderJobActive = jobActive && job?.kind === 'render_full';
  const finalUrl = finalTab === 'new' ? session.finalVideoUrl : session.compareVideoUrl;
  const finalSrc = withMediaKey(finalUrl, revision);

  const nav = (
    <div className="rmk-stage-nav">
      <IconButton
        type="button"
        variant="ghost"
        size="sm"
        aria-label={s.prev}
        icon={<ChevronLeft size={15} aria-hidden="true" />}
        disabled={shotIndex <= 0}
        onClick={() => onSelectShot(shotIndex - 1)}
      />
      <span>{formatCopy(s.shotOf, { n: shotIndex + 1, total: shots.length })}</span>
      <IconButton
        type="button"
        variant="ghost"
        size="sm"
        aria-label={s.next}
        icon={<ChevronRight size={15} aria-hidden="true" />}
        disabled={shotIndex >= shots.length - 1}
        onClick={() => onSelectShot(shotIndex + 1)}
      />
    </div>
  );

  return (
    <div className="rmk-stage" data-testid="remake-stage">
      <div className="rmk-stage-head">
        <Tabs variant="pill" size="sm" value={tab} onValueChange={(next) => setTab(next as StageTab)}>
          <TabsList aria-label={s.tabsLabel}>
            <TabsIndicator />
            <TabsTrigger value="compare" data-testid="remake-stage-compare">
              {s.tabCompare}
            </TabsTrigger>
            <TabsTrigger value="sync" data-testid="remake-stage-sync">
              {s.tabSync}
            </TabsTrigger>
            <TabsTrigger value="final" data-testid="remake-stage-final">
              {s.tabFinal}
            </TabsTrigger>
          </TabsList>
        </Tabs>
        {nav}
      </div>

      {tab === 'compare' && (
        <>
          <div className="rmk-canvas">
            {cloneFrame && origFrame ? (
              <div className="rmk-canvas-body">
                <CompareSlider
                  origUrl={origFrame}
                  cloneUrl={cloneFrame}
                  ratio={ratio}
                  label={s.sliderLabel}
                  originalLabel={s.original}
                  remakeLabel={s.remake}
                />
              </div>
            ) : (
              <div className="rmk-canvas-body" data-layout="duo">
                <div className="rmk-frame" style={ratioStyle(ratio)}>
                  {origFrame && <img src={origFrame} alt="" />}
                  <FrameTag side="left" label={s.original} />
                </div>
                {shot.keepOriginal ? (
                  <StageSlot ratio={ratio} kept title={s.keepOriginal} testId="remake-frame-kept" />
                ) : frameRunning ? (
                  <StageSlot ratio={ratio} running title={s.frameRunning} testId="remake-frame-running" />
                ) : shot.keyframeStatus === 'error' ? (
                  <StageSlot
                    ratio={ratio}
                    title={s.frameError}
                    actionLabel={s.retry}
                    actionDisabled={busy}
                    onAction={() => onGenerateFrame(shotIndex, true)}
                    testId="remake-frame-error"
                  />
                ) : (
                  <StageSlot
                    ratio={ratio}
                    title={s.frameIdle}
                    actionLabel={s.generateFrame}
                    actionDisabled={busy}
                    onAction={() => onGenerateFrame(shotIndex, false)}
                    testId="remake-frame-idle"
                  />
                )}
              </div>
            )}
          </div>
          <div className="rmk-console">
            <div className="rmk-console-info">
              <strong>#{shotIndex + 1}</strong>
              <span className="rmk-mono">{formatTimecode(shot.startSec, shot.endSec)}</span>
            </div>
            <div className="rmk-console-actions">
              {!shot.keepOriginal && (
                <Button
                  type="button"
                  variant="secondary"
                  size="md"
                  icon={<RefreshCw size={13} aria-hidden="true" />}
                  disabled={busy || frameRunning}
                  onClick={() => onGenerateFrame(shotIndex, Boolean(cloneFrame))}
                >
                  {cloneFrame ? t.remake.shots.reroll : s.generateFrame}
                </Button>
              )}
              {!shot.keepOriginal && (
                <Button
                  type="button"
                  variant="secondary"
                  size="md"
                  icon={<Play size={13} aria-hidden="true" />}
                  disabled={busy || !cloneFrame || videoRunning}
                  onClick={() => {
                    setTab('sync');
                    onAudition(shotIndex);
                  }}
                >
                  {s.auditionShot}
                </Button>
              )}
            </div>
          </div>
        </>
      )}

      {tab === 'sync' && (
        <>
          <div className="rmk-canvas">
            <div className="rmk-canvas-body" data-layout="duo">
              <div className="rmk-frame" style={ratioStyle(ratio)}>
                {origClip && (
                  <video
                    ref={origRef}
                    src={origClip}
                    playsInline
                    preload="metadata"
                    onTimeUpdate={syncFromMaster}
                    onLoadedMetadata={(event) => {
                      const value = event.currentTarget.duration;
                      if (Number.isFinite(value) && value > 0) {
                        setTransport((prev) => ({ ...prev, duration: value }));
                      }
                    }}
                    onEnded={() => setTransport((prev) => ({ ...prev, playing: false }))}
                  />
                )}
                <FrameTag side="left" label={s.original} />
              </div>
              {shot.keepOriginal ? (
                <StageSlot ratio={ratio} kept title={s.keepOriginal} testId="remake-video-kept" />
              ) : videoRunning ? (
                <StageSlot ratio={ratio} running title={s.videoRunning} testId="remake-video-running" />
              ) : shot.ttsStatus === 'error' || shot.videoStatus === 'error' ? (
                <StageSlot
                  ratio={ratio}
                  title={shot.ttsStatus === 'error' ? s.ttsError : s.videoError}
                  actionLabel={s.retry}
                  actionDisabled={busy}
                  onAction={() => onAudition(shotIndex)}
                  testId="remake-video-error"
                />
              ) : cloneVideo ? (
                <div className="rmk-frame" style={ratioStyle(ratio)}>
                  <video ref={cloneRef} src={cloneVideo} playsInline preload="metadata" />
                  <FrameTag side="right" label={s.remake} />
                </div>
              ) : (
                <StageSlot
                  ratio={ratio}
                  title={s.videoIdle}
                  actionLabel={s.auditionShot}
                  actionDisabled={busy || !cloneFrame}
                  onAction={() => onAudition(shotIndex)}
                  testId="remake-video-idle"
                />
              )}
            </div>
          </div>
          <div className="rmk-console">
            <div className="rmk-transport" data-testid="remake-transport">
              <IconButton
                type="button"
                variant="secondary"
                size="sm"
                aria-label={transport.playing ? s.pause : s.play}
                icon={
                  transport.playing ? (
                    <Pause size={14} aria-hidden="true" />
                  ) : (
                    <Play size={14} aria-hidden="true" />
                  )
                }
                onClick={togglePlay}
              />
              <div className="rmk-transport-seek">
                <Slider
                  label={s.seek}
                  value={Math.min(transport.time, duration)}
                  min={0}
                  max={Math.max(duration, 0.1)}
                  step={0.1}
                  onPreview={(next) => setTransport((prev) => ({ ...prev, time: next }))}
                  onCommit={seekTo}
                />
              </div>
              <span className="rmk-transport-time">
                {formatClock(transport.time)} / {formatClock(duration)}
              </span>
              <IconButton
                type="button"
                variant="ghost"
                size="sm"
                aria-label={transport.muted ? s.unmute : s.mute}
                icon={
                  transport.muted ? (
                    <VolumeX size={14} aria-hidden="true" />
                  ) : (
                    <Volume2 size={14} aria-hidden="true" />
                  )
                }
                onClick={() => setTransport((prev) => ({ ...prev, muted: !prev.muted }))}
              />
            </div>
            {(cloneVideo || ttsAudio) && (
              <div className="rmk-console-actions">
                {dubStale && (
                  <>
                    <span className="rmk-note">{s.dubPending}</span>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      disabled={busy || !cloneFrame}
                      onClick={() => onAudition(shotIndex)}
                    >
                      {s.auditionShot}
                    </Button>
                  </>
                )}
                {ttsAudio && (
                  <>
                    <audio ref={ttsRef} src={ttsAudio} preload="metadata" />
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      icon={<Volume2 size={12} aria-hidden="true" />}
                      onClick={() => {
                        const el = ttsRef.current;
                        if (!el) return;
                        el.currentTime = 0;
                        void el.play().catch(() => undefined);
                      }}
                    >
                      {s.dubPreview}
                    </Button>
                  </>
                )}
                {cloneVideo && (
                  <div className="rmk-chips" role="group" aria-label={s.soundRemake}>
                    <Button
                      type="button"
                      variant="plain"
                      className="rmk-chip"
                      aria-pressed={transport.sound === 'original'}
                      onClick={() => setTransport((prev) => ({ ...prev, sound: 'original' }))}
                    >
                      {s.soundOriginal}
                    </Button>
                    <Button
                      type="button"
                      variant="plain"
                      className="rmk-chip"
                      aria-pressed={transport.sound === 'remake'}
                      onClick={() => setTransport((prev) => ({ ...prev, sound: 'remake' }))}
                    >
                      {soundRemakeLabel}
                    </Button>
                  </div>
                )}
              </div>
            )}
          </div>
        </>
      )}

      {tab === 'final' && (
        <>
          <div className="rmk-canvas">
            {finalSrc ? (
              <div className="rmk-canvas-body">
                <div className="rmk-frame rmk-frame-contain" style={ratioStyle(ratio)}>
                  <video key={finalSrc} src={finalSrc} controls playsInline preload="metadata" />
                </div>
              </div>
            ) : (
              <div className="rmk-canvas-state">
                <span className="rmk-canvas-state-icon">
                  {renderJobActive ? (
                    <Loader2 size={20} className="otv-spin" aria-hidden="true" />
                  ) : (
                    <Clapperboard size={20} aria-hidden="true" />
                  )}
                </span>
                <span className="rmk-canvas-state-title">
                  {renderJobActive ? s.finalRunning : s.finalEmpty}
                </span>
                {!renderJobActive && <span className="rmk-canvas-state-hint">{s.finalEmptyHint}</span>}
              </div>
            )}
          </div>
          <div className="rmk-console">
            <div className="rmk-console-info">
              {session.finalVideoUrl && session.compareVideoUrl ? (
                <Tabs
                  variant="pill"
                  size="sm"
                  value={finalTab}
                  onValueChange={(next) => setFinalTab(next as 'new' | 'compare')}
                >
                  <TabsList aria-label={s.finalTabsLabel}>
                    <TabsIndicator />
                    <TabsTrigger value="new">{s.finalNew}</TabsTrigger>
                    <TabsTrigger value="compare">{s.finalCompare}</TabsTrigger>
                  </TabsList>
                </Tabs>
              ) : (
                <strong>{session.finalVideoUrl ? s.finalNew : session.compareVideoUrl ? s.finalCompare : ''}</strong>
              )}
            </div>
            <div className="rmk-console-actions">
              {withMediaKey(session.finalVideoUrl, revision) && (
                <Button
                  type="button"
                  variant="secondary"
                  size="md"
                  icon={<Download size={13} aria-hidden="true" />}
                  onClick={() => window.open(withMediaKey(session.finalVideoUrl, revision), '_blank')}
                  data-testid="remake-download-new"
                >
                  {s.downloadNew}
                </Button>
              )}
              {withMediaKey(session.compareVideoUrl, revision) && (
                <Button
                  type="button"
                  variant="secondary"
                  size="md"
                  icon={<Download size={13} aria-hidden="true" />}
                  onClick={() => window.open(withMediaKey(session.compareVideoUrl, revision), '_blank')}
                  data-testid="remake-download-compare"
                >
                  {s.downloadCompare}
                </Button>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
