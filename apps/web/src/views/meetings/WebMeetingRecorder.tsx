import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import { Mic, Pause, Play, Square, X } from 'lucide-react';
import { ActionTooltip } from '../../primitives';
import { formatClockSec, pad2 } from './formatters';

export interface WebMeetingRecorderProps {
  disabled: boolean;
  targetMeetingTitle: string | null;
  onRecordingComplete: (file: File) => Promise<void>;
}

type RecorderPhase =
  | 'idle'
  | 'requesting'
  | 'recording'
  | 'paused'
  | 'uploading'
  | 'error';

const METER_BAR_COUNT = 12;
const IDLE_BARS = Array.from({ length: METER_BAR_COUNT }, () => 0.12);

function isMediaRecorderSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    Boolean(navigator.mediaDevices?.getUserMedia) &&
    typeof MediaRecorder !== 'undefined'
  );
}

function pickSupportedMimeType(): string {
  if (typeof MediaRecorder === 'undefined') return 'audio/webm';
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/mp4',
    'audio/ogg;codecs=opus',
  ];
  for (const mime of candidates) {
    if (
      typeof MediaRecorder.isTypeSupported === 'function' &&
      MediaRecorder.isTypeSupported(mime)
    ) {
      return mime;
    }
  }
  return '';
}

function buildRecordingFilename(mimeType: string): string {
  const now = new Date();
  const stamp = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`;
  const ext = mimeType.includes('mp4')
    ? 'm4a'
    : mimeType.includes('ogg')
      ? 'ogg'
      : 'webm';
  return `meeting-recording-${stamp}.${ext}`;
}

export function WebMeetingRecorder({
  disabled,
  targetMeetingTitle,
  onRecordingComplete,
}: WebMeetingRecorderProps) {
  const supported = isMediaRecorderSupported();
  const [phase, setPhase] = useState<RecorderPhase>('idle');
  const [elapsedSec, setElapsedSec] = useState(0);
  const [meterBars, setMeterBars] = useState<number[]>(IDLE_BARS);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const discardOnStopRef = useRef(false);
  const rafRef = useRef<number | null>(null);
  const timerRef = useRef<number | null>(null);

  const cleanupMedia = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        track.stop();
      }
      streamRef.current = null;
    }
    if (audioCtxRef.current) {
      void audioCtxRef.current.close().catch(() => {});
      audioCtxRef.current = null;
    }
    analyserRef.current = null;
    recorderRef.current = null;
    setMeterBars(IDLE_BARS);
  }, []);

  useEffect(() => cleanupMedia, [cleanupMedia]);

  const startMeterLoop = useCallback(() => {
    const analyser = analyserRef.current;
    if (!analyser) return;
    const buffer = new Uint8Array(analyser.frequencyBinCount);
    const tick = () => {
      const activeAnalyser = analyserRef.current;
      if (!activeAnalyser) return;
      activeAnalyser.getByteFrequencyData(buffer);
      const bucketSize = Math.max(
        1,
        Math.floor(buffer.length / METER_BAR_COUNT),
      );
      const next: number[] = [];
      for (let i = 0; i < METER_BAR_COUNT; i += 1) {
        let sum = 0;
        const start = i * bucketSize;
        for (let j = 0; j < bucketSize; j += 1) {
          sum += buffer[start + j] ?? 0;
        }
        const avg = sum / bucketSize / 255;
        next.push(Math.max(0.12, Math.min(1, avg * 1.6)));
      }
      setMeterBars(next);
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
  }, []);

  const handleStart = async () => {
    if (!supported || disabled) return;
    setErrorMsg(null);
    setPhase('requesting');
    discardOnStopRef.current = false;
    chunksRef.current = [];
    setElapsedSec(0);

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;

      const AudioCtx =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext })
          .webkitAudioContext;
      if (AudioCtx) {
        const ctx = new AudioCtx();
        const source = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 128;
        analyser.smoothingTimeConstant = 0.75;
        source.connect(analyser);
        audioCtxRef.current = ctx;
        analyserRef.current = analyser;
      }

      const mimeType = pickSupportedMimeType();
      const recorder = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream);
      recorderRef.current = recorder;

      recorder.ondataavailable = (event: BlobEvent) => {
        if (event.data && event.data.size > 0) {
          chunksRef.current.push(event.data);
        }
      };

      recorder.onstop = () => {
        const shouldDiscard = discardOnStopRef.current;
        const recordedMime = recorder.mimeType || mimeType || 'audio/webm';
        const recordedChunks = [...chunksRef.current];
        chunksRef.current = [];
        cleanupMedia();

        if (shouldDiscard || recordedChunks.length === 0) {
          setElapsedSec(0);
          setPhase('idle');
          return;
        }

        const blob = new Blob(recordedChunks, { type: recordedMime });
        const file = new File([blob], buildRecordingFilename(recordedMime), {
          type: recordedMime,
        });

        setPhase('uploading');
        void onRecordingComplete(file)
          .then(() => {
            setElapsedSec(0);
            setPhase('idle');
          })
          .catch((err) => {
            setErrorMsg(
              err instanceof Error ? err.message : '录音上传失败，请重试',
            );
            setPhase('error');
          });
      };

      recorder.start(500);
      setPhase('recording');
      startMeterLoop();
      timerRef.current = window.setInterval(() => {
        setElapsedSec((prev) => prev + 1);
      }, 1000);
    } catch (err) {
      cleanupMedia();
      const rawMsg = err instanceof Error ? err.message : '';
      setErrorMsg(
        rawMsg
          ? `无法开启麦克风：${rawMsg}`
          : '无法访问麦克风，请检查浏览器权限设置或改用上传录音',
      );
      setPhase('error');
    }
  };

  const handleTogglePause = () => {
    const recorder = recorderRef.current;
    if (!recorder) return;
    if (phase === 'recording' && recorder.state === 'recording') {
      recorder.pause();
      if (timerRef.current !== null) {
        window.clearInterval(timerRef.current);
        timerRef.current = null;
      }
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      setMeterBars(IDLE_BARS);
      setPhase('paused');
    } else if (phase === 'paused' && recorder.state === 'paused') {
      recorder.resume();
      startMeterLoop();
      timerRef.current = window.setInterval(() => {
        setElapsedSec((prev) => prev + 1);
      }, 1000);
      setPhase('recording');
    }
  };

  const handleStopAndUpload = () => {
    const recorder = recorderRef.current;
    if (!recorder || recorder.state === 'inactive') return;
    discardOnStopRef.current = false;
    recorder.stop();
  };

  const handleDiscard = () => {
    const recorder = recorderRef.current;
    discardOnStopRef.current = true;
    if (recorder && recorder.state !== 'inactive') {
      recorder.stop();
    } else {
      cleanupMedia();
      setElapsedSec(0);
      setPhase('idle');
    }
  };

  if (!supported) {
    return (
      <ActionTooltip label="当前浏览器不支持麦克风录音，请在详情中上传音频">
        <button
          type="button"
          className="meet-btn-secondary"
          disabled
          aria-label="当前浏览器不支持麦克风录音"
        >
          <Mic size={14} strokeWidth={1.75} />
          <span>不支持录音</span>
        </button>
      </ActionTooltip>
    );
  }

  if (phase === 'idle' || phase === 'requesting' || phase === 'uploading') {
    return (
      <button
        type="button"
        className="meet-btn-secondary"
        disabled={disabled || phase !== 'idle'}
        onClick={() => void handleStart()}
      >
        <Mic size={14} strokeWidth={1.75} />
        <span>
          {phase === 'requesting'
            ? '请求麦克风…'
            : phase === 'uploading'
              ? '上传录音中…'
              : '开始录音'}
        </span>
      </button>
    );
  }

  if (phase === 'error') {
    return (
      <div className="meet-recorder-error-inline" role="alert">
        <span className="meet-recorder-error-text">{errorMsg}</span>
        <button
          type="button"
          className="meet-btn-secondary"
          onClick={() => {
            setErrorMsg(null);
            setPhase('idle');
          }}
        >
          重试
        </button>
      </div>
    );
  }

  return (
    <div
      className="meet-recorder-live"
      role="region"
      aria-label="浏览器麦克风录音控制"
    >
      <div className="meet-recorder-pipl">
        <span
          className={`meet-recorder-dot${phase === 'paused' ? ' is-paused' : ''}`}
          aria-hidden="true"
        />
        <span className="meet-recorder-pipl-text">
          {phase === 'paused' ? '已暂停' : '录音中'} ·{' '}
          {targetMeetingTitle
            ? `上传至「${targetMeetingTitle}」`
            : '停止后将自动新建会议'}
          （PIPL 告知：请确保已提示参会人）
        </span>
      </div>

      <div className="meet-recorder-controls">
        <div className="meet-recorder-meter" aria-hidden="true">
          {meterBars.map((level, idx) => (
            <span
              key={idx}
              className="meet-recorder-bar"
              style={{ '--bar-scale': level } as CSSProperties}
            />
          ))}
        </div>

        <span className="meet-recorder-clock tabular-nums">
          {formatClockSec(elapsedSec)}
        </span>

        <ActionTooltip label={phase === 'paused' ? '继续录音' : '暂停录音'}>
          <button
            type="button"
            className="meet-icon-btn"
            aria-label={phase === 'paused' ? '继续录音' : '暂停录音'}
            onClick={handleTogglePause}
          >
            {phase === 'paused' ? (
              <Play size={13} strokeWidth={2} />
            ) : (
              <Pause size={13} strokeWidth={2} />
            )}
          </button>
        </ActionTooltip>

        <button
          type="button"
          className="meet-btn-danger"
          onClick={handleStopAndUpload}
        >
          <Square size={12} strokeWidth={2} />
          <span>停止并上传</span>
        </button>

        <ActionTooltip label="放弃本次录音">
          <button
            type="button"
            className="meet-icon-btn"
            aria-label="放弃本次录音"
            onClick={handleDiscard}
          >
            <X size={13} strokeWidth={2} />
          </button>
        </ActionTooltip>
      </div>
    </div>
  );
}
