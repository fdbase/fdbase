import { useCallback, useEffect, useState } from 'react';
import { ApiRequestError, humanizeApiError } from '../api/client';
import { getPublicForm, submitPublicForm } from '../api/endpoints';
import type {
  PublicFormSubmitResponse,
  PublicFormViewResponse,
} from '../api/types';
import { validatePublicFormDraft } from './tables/tableContract';

export type PublicFormState =
  | { status: 'loading' }
  | {
      status: 'passcode_required';
      errorMessage: string | null;
      unlocking: boolean;
    }
  | { status: 'not_found' }
  | { status: 'error'; message: string }
  | {
      status: 'ready';
      form: PublicFormViewResponse;
      passcode: string | null;
      submitting: boolean;
      submitError: string | null;
    }
  | {
      status: 'submitted';
      form: PublicFormViewResponse;
      passcode: string | null;
      receipt: PublicFormSubmitResponse;
    };

export function usePublicFormShare(token: string, viewId?: string | null) {
  const [state, setState] = useState<PublicFormState>({ status: 'loading' });
  const [draft, setDraft] = useState<Record<string, unknown>>({});
  const [passcodeInput, setPasscodeInput] = useState('');
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setState({ status: 'loading' });
    getPublicForm(token, { view_id: viewId ?? undefined }, controller.signal)
      .then((form) => {
        if (!controller.signal.aborted) {
          setState({
            status: 'ready',
            form,
            passcode: null,
            submitting: false,
            submitError: null,
          });
        }
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        if (err instanceof ApiRequestError) {
          if (err.status === 403) {
            setState({
              status: 'passcode_required',
              errorMessage: null,
              unlocking: false,
            });
            return;
          }
          if (err.status === 404) {
            setState({ status: 'not_found' });
            return;
          }
        }
        setState({ status: 'error', message: humanizeApiError(err) });
      });

    return () => controller.abort();
  }, [reloadTick, token, viewId]);

  const unlock = useCallback(async () => {
    if (state.status !== 'passcode_required' || state.unlocking) return;
    const trimmed = passcodeInput.trim();
    if (!trimmed) {
      setState({
        status: 'passcode_required',
        errorMessage: '请输入提取码后再试。',
        unlocking: false,
      });
      return;
    }
    setState({
      status: 'passcode_required',
      errorMessage: null,
      unlocking: true,
    });
    try {
      const form = await getPublicForm(token, {
        passcode: trimmed,
        view_id: viewId ?? undefined,
      });
      setState({
        status: 'ready',
        form,
        passcode: trimmed,
        submitting: false,
        submitError: null,
      });
    } catch (err) {
      if (err instanceof ApiRequestError) {
        if (err.status === 403) {
          setState({
            status: 'passcode_required',
            errorMessage: '提取码不正确，请核对后重试。',
            unlocking: false,
          });
          return;
        }
        if (err.status === 404) {
          setState({ status: 'not_found' });
          return;
        }
      }
      setState({
        status: 'passcode_required',
        errorMessage: humanizeApiError(err),
        unlocking: false,
      });
    }
  }, [passcodeInput, state, token, viewId]);

  const updateField = useCallback((key: string, value: unknown) => {
    setDraft((prev) => ({ ...prev, [key]: value }));
  }, []);

  const submit = useCallback(async () => {
    if (state.status !== 'ready' || state.submitting) return;
    const validated = validatePublicFormDraft(state.form.fields, draft);
    if (!validated.ok) {
      setState((prev) =>
        prev.status === 'ready' ? { ...prev, submitError: validated.error } : prev,
      );
      return;
    }

    setState((prev) =>
      prev.status === 'ready'
        ? { ...prev, submitting: true, submitError: null }
        : prev,
    );
    try {
      const receipt = await submitPublicForm(
        token,
        {
          data: validated.data,
          view_id: state.form.view_id,
          ...(state.passcode ? { passcode: state.passcode } : {}),
        },
        { view_id: state.form.view_id },
      );
      setDraft({});
      setState({
        status: 'submitted',
        form: state.form,
        passcode: state.passcode,
        receipt,
      });
    } catch (err) {
      setState((prev) =>
        prev.status === 'ready'
          ? { ...prev, submitting: false, submitError: humanizeApiError(err) }
          : prev,
      );
    }
  }, [draft, state, token]);

  const resetForAnother = useCallback(() => {
    setState((prev) =>
      prev.status === 'submitted'
        ? {
            status: 'ready',
            form: prev.form,
            passcode: prev.passcode,
            submitting: false,
            submitError: null,
          }
        : prev,
    );
  }, []);

  const reload = useCallback(() => setReloadTick((n) => n + 1), []);

  return {
    state,
    draft,
    passcodeInput,
    setPasscodeInput,
    unlock,
    updateField,
    submit,
    resetForAnother,
    reload,
  };
}
