import { useEffect, useState } from 'react';
import { humanizeApiError } from '../api/client';
import { fetchMeetingAudioBlob } from '../api/meetings';
import type { MeetingId } from '../api/types';

export type MeetingAudioSourceState =
  | { status: 'empty'; objectUrl: null; error: null }
  | { status: 'loading'; objectUrl: null; error: null }
  | { status: 'ready'; objectUrl: string; error: null }
  | { status: 'error'; objectUrl: null; error: string };

/**
 * Fetches authenticated meeting audio as a Blob ObjectURL and cleanly revokes
 * it when the meeting changes, audio is replaced, or the component unmounts.
 */
export function useMeetingAudioSource(
  meetingId: MeetingId,
  hasAudio: boolean,
  revisionKey: string,
): MeetingAudioSourceState {
  const [state, setState] = useState<MeetingAudioSourceState>({
    status: hasAudio ? 'loading' : 'empty',
    objectUrl: null,
    error: null,
  });

  useEffect(() => {
    if (!hasAudio || !meetingId) {
      setState({ status: 'empty', objectUrl: null, error: null });
      return;
    }

    const controller = new AbortController();
    let createdUrl: string | null = null;
    setState({ status: 'loading', objectUrl: null, error: null });

    void fetchMeetingAudioBlob(meetingId, controller.signal)
      .then((blob) => {
        if (controller.signal.aborted) return;
        createdUrl = URL.createObjectURL(blob);
        setState({ status: 'ready', objectUrl: createdUrl, error: null });
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setState({
          status: 'error',
          objectUrl: null,
          error: humanizeApiError(err),
        });
      });

    return () => {
      controller.abort();
      if (createdUrl) {
        URL.revokeObjectURL(createdUrl);
      }
    };
  }, [hasAudio, meetingId, revisionKey]);

  return state;
}
