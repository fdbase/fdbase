import {
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type CSSProperties,
} from 'react';
import {
  Download,
  FileAudio,
  Pause,
  Play,
  Upload,
} from 'lucide-react';
import type { MeetingId } from '../../api/types';
import { useMeetingAudioSource } from '../../hooks/useMeetingAudio';
import { ActionTooltip, Select } from '../../primitives';
import {
  formatBytes,
  formatClockSec,
  PLAYBACK_RATE_OPTIONS,
} from './formatters';

export interface SeekRequest {
  timeSec: number;
  seq: number;
}

export interface MeetingAudioPlayerProps {
  meetingId: MeetingId;
  hasAudio: boolean;
  audioFilename?: string | null;
  audioMimeType?: string | null;
  audioSizeBytes: number;
  audioDurationMs?: number;
  audioRevision: string;
  uploading: boolean;
  currentTimeSec: number;
  seekRequest: SeekRequest | null;
  onTimeUpdate: (timeSec: number) => void;
  onUploadFile: (file: File) => Promise<void>;
  onDownload: () => Promise<void>;
}

type PlaybackState = 'paused' | 'playing';

export function MeetingAudioPlayer({
  meetingId,
  hasAudio,
  audioFilename,
  audioMimeType,
  audioSizeBytes,
  audioDurationMs,
  audioRevision,
  uploading,
  currentTimeSec,
  seekRequest,
  onTimeUpdate,
  onUploadFile,
  onDownload,
}: MeetingAudioPlayerProps) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const source = useMeetingAudioSource(meetingId, hasAudio, audioRevision);

  const [playback, setPlayback] = useState<PlaybackState>('paused');
  const [durationSec, setDurationSec] = useState<number>(
    audioDurationMs ? audioDurationMs / 1000 : 0,
  );
  const [playbackRate, setPlaybackRate] = useState<string>('1');

  useEffect(() => {
    setPlayback('paused');
    setDurationSec(audioDurationMs ? audioDurationMs / 1000 : 0);
  }, [audioDurationMs, audioRevision, meetingId]);

  useEffect(() => {
    const el = audioRef.current;
    if (!el) return;
    const rate = Number(playbackRate);
    if (Number.isFinite(rate) && rate > 0) {
      el.playbackRate = rate;
    }
  }, [playbackRate, source.objectUrl]);

  const lastSeekSeqRef = useRef<number>(0);
  useEffect(() => {
    if (!seekRequest || seekRequest.seq === lastSeekSeqRef.current) return;
    lastSeekSeqRef.current = seekRequest.seq;
    const el = audioRef.current;
    const targetSec = Math.max(0, seekRequest.timeSec);
    if (el) {
      const clamped =
        Number.isFinite(el.duration) && el.duration > 0
          ? Math.min(targetSec, el.duration)
          : targetSec;
      el.currentTime = clamped;
      onTimeUpdate(clamped);
      if (el.paused) {
        void el
          .play()
          .then(() => setPlayback('playing'))
          .catch(() => {
            // Autoplay may be blocked; seek position is still updated.
          });
      }
    } else {
      onTimeUpdate(targetSec);
    }
  }, [onTimeUpdate, seekRequest]);

  const handleTogglePlay = async () => {
    const el = audioRef.current;
    if (!el || source.status !== 'ready') return;
    if (el.paused) {
      try {
        await el.play();
        setPlayback('playing');
      } catch {
        setPlayback('paused');
      }
    } else {
      el.pause();
      setPlayback('paused');
    }
  };

  const handleScrub = (event: ChangeEvent<HTMLInputElement>) => {
    const nextSec = Number(event.target.value);
    if (!Number.isFinite(nextSec)) return;
    const el = audioRef.current;
    if (el) {
      el.currentTime = nextSec;
    }
    onTimeUpdate(nextSec);
  };

  const handleAudioPicked = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    await onUploadFile(file);
  };

  const effectiveDuration =
    durationSec > 0
      ? durationSec
      : audioDurationMs
        ? audioDurationMs / 1000
        : 0;
  const progressPct =
    effectiveDuration > 0
      ? Math.min(100, Math.max(0, (currentTimeSec / effectiveDuration) * 100))
      : 0;

  return (
    <div className="meet-audio-panel">
      <div className="meet-audio-top">
        <div className="meet-audio-info">
          <FileAudio size={18} strokeWidth={1.75} />
          <div className="meet-audio-meta-col">
            <div className="meet-audio-name">
              {hasAudio ? (audioFilename ?? '会议录音附件') : '未上传录音'}
            </div>
            {hasAudio ? (
              <div className="meet-audio-size tabular-nums">
                {formatBytes(audioSizeBytes)}
                {audioMimeType ? ` · ${audioMimeType}` : ''}
                {effectiveDuration > 0
                  ? ` · ${formatClockSec(effectiveDuration)}`
                  : ''}
              </div>
            ) : (
              <div className="meet-audio-size">
                支持上传音频文件或使用工具栏麦克风一键录音
              </div>
            )}
          </div>
        </div>

        <div className="meet-audio-actions">
          <input
            ref={fileInputRef}
            type="file"
            accept="audio/*,.mp3,.wav,.m4a,.ogg,.webm,.flac"
            className="meet-hidden-input"
            onChange={(e) => void handleAudioPicked(e)}
          />
          <button
            type="button"
            className="meet-btn-secondary"
            disabled={uploading}
            onClick={() => fileInputRef.current?.click()}
          >
            <Upload size={13} strokeWidth={1.75} />
            <span>
              {uploading ? '上传中…' : hasAudio ? '替换录音' : '上传录音'}
            </span>
          </button>

          {hasAudio ? (
            <ActionTooltip label="下载录音">
              <button
                type="button"
                className="meet-icon-btn"
                aria-label="下载录音"
                onClick={() => void onDownload()}
              >
                <Download size={14} strokeWidth={1.75} />
              </button>
            </ActionTooltip>
          ) : null}
        </div>
      </div>

      {hasAudio ? (
        <div className="meet-player-bar">
          <audio
            ref={audioRef}
            src={source.objectUrl ?? undefined}
            preload="metadata"
            onLoadedMetadata={(e) => {
              const d = e.currentTarget.duration;
              if (Number.isFinite(d) && d > 0) {
                setDurationSec(d);
              }
            }}
            onTimeUpdate={(e) => {
              onTimeUpdate(e.currentTarget.currentTime);
            }}
            onPlay={() => setPlayback('playing')}
            onPause={() => setPlayback('paused')}
            onEnded={() => setPlayback('paused')}
          />

          <ActionTooltip
            label={playback === 'playing' ? '暂停播放' : '播放录音'}
          >
            <button
              type="button"
              className="meet-play-btn"
              aria-label={playback === 'playing' ? '暂停播放' : '播放录音'}
              disabled={source.status !== 'ready'}
              onClick={() => void handleTogglePlay()}
            >
              {playback === 'playing' ? (
                <Pause size={14} strokeWidth={2} />
              ) : (
                <Play size={14} strokeWidth={2} />
              )}
            </button>
          </ActionTooltip>

          <div className="meet-player-progress">
            <input
              type="range"
              className="meet-player-slider"
              aria-label="播放进度"
              min={0}
              max={effectiveDuration > 0 ? effectiveDuration : 1}
              step={0.1}
              value={Math.min(
                currentTimeSec,
                effectiveDuration > 0 ? effectiveDuration : 1,
              )}
              disabled={source.status !== 'ready'}
              style={
                { '--progress-pct': `${progressPct}%` } as CSSProperties
              }
              onChange={handleScrub}
            />
            <div className="meet-player-time tabular-nums">
              <span>{formatClockSec(currentTimeSec)}</span>
              <span>
                {source.status === 'loading'
                  ? '加载音频中…'
                  : source.status === 'error'
                    ? '音频加载失败'
                    : formatClockSec(effectiveDuration)}
              </span>
            </div>
          </div>

          <Select
            ariaLabel="播放倍速"
            className="meet-rate-select"
            value={playbackRate}
            onChange={(val) => setPlaybackRate(val)}
            options={PLAYBACK_RATE_OPTIONS}
          />
        </div>
      ) : null}

      {source.status === 'error' ? (
        <div className="meet-player-error" role="alert">
          {source.error}
        </div>
      ) : null}
    </div>
  );
}
