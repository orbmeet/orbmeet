import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Editor } from "tldraw";
import type { CodeLanguage, CodeShape } from "@orbmeet/whiteboard-core/code-shape-schema";
import { composeOutput } from "./compose-output";
import { cancelCodeRun, runCode } from "./run-code";

/**
 * How long a run may wait before the spinner admits it is waiting on a cold
 * container rather than on the program. Short enough to land before anyone
 * decides the button is broken, long enough that a warm run — the common case —
 * never shows it at all.
 */
const COLD_START_NOTICE_MS = 3_000;

interface UseCodeCellExecutionOptions {
  editor: Editor;
  shapeId: CodeShape["id"];
  localCode: string;
  language: CodeLanguage;
  isReadonly: boolean;
  whiteboardToken: string | undefined;
  publishSource: (source: string) => void;
  updateProps: (props: Partial<CodeShape["props"]>) => void;
  onOutputReady: () => void;
}

export function useCodeCellExecution({
  editor,
  shapeId,
  localCode,
  language,
  isReadonly,
  whiteboardToken,
  publishSource,
  updateProps,
  onOutputReady,
}: UseCodeCellExecutionOptions) {
  const [isRunning, setIsRunning] = useState(false);
  /**
   * Set once a run has been waiting long enough that the container is probably
   * still starting. Cold starts pull a multi-gigabyte toolchain image, so the
   * first run on an idle board legitimately takes several seconds — long enough
   * that an unchanging "Running…" reads as a hang.
   */
  const [isStartingRunner, setIsStartingRunner] = useState(false);

  const whiteboardTokenRef = useRef(whiteboardToken);
  useLayoutEffect(() => {
    whiteboardTokenRef.current = whiteboardToken;
  }, [whiteboardToken]);

  const canRun = !isReadonly && Boolean(whiteboardToken);

  /**
   * The run in flight, and what it was launched for.
   *
   * A result is only meaningful for the exact source and language that produced
   * it, so the run carries them: anything that changes what the cell *would* run
   * — a keystroke here, a collaborator's edit, a new language — makes the
   * pending result an answer to a question nobody is asking any more, and the
   * controller is how it gets abandoned rather than written to the board.
   */
  const activeRunRef = useRef<{
    controller: AbortController;
    runId: string;
    source: string;
    language: CodeLanguage;
  } | null>(null);

  /** Ends the run in flight, if there is one, without touching what it would have written. */
  const abandonRun = useCallback(() => {
    const active = activeRunRef.current;
    if (!active) return;
    activeRunRef.current = null;
    void cancelCodeRun(active.runId, { token: whiteboardTokenRef.current });
    active.controller.abort();
    setIsRunning(false);
    setIsStartingRunner(false);
  }, []);

  // tldraw may unmount a shape merely because it left the viewport. The HTTP
  // request belongs to the component that started it, so culling must stop the
  // server process as well as prevent a late result from being published.
  useEffect(() => () => abandonRun(), [abandonRun]);

  const handleRun = useCallback(async () => {
    if (!canRun) return;

    // What this run is for. Captured before anything can change it, and the
    // result is checked against it rather than against whatever the cell holds
    // by the time the runner answers.
    const source = localCode;
    const runLanguage = language;

    // Publish the source before the result, so what the board shows as the
    // output is never attributed to code nobody else has seen yet.
    publishSource(source);
    // Pressing Run again, or Ctrl+Enter, replaces the run rather than racing it.
    abandonRun();

    const controller = new AbortController();
    const runId = crypto.randomUUID();
    activeRunRef.current = { controller, runId, source, language: runLanguage };
    setIsRunning(true);
    const coldStartNotice = setTimeout(() => {
      if (!controller.signal.aborted) setIsStartingRunner(true);
    }, COLD_START_NOTICE_MS);

    try {
      const result = await runCode(source, runLanguage, {
        token: whiteboardToken,
        signal: controller.signal,
        runId,
      });
      // Two guards for two different ways a result stops being the answer.
      // Abandoned: someone changed the source, pressed Stop, or started another
      // run — this component knows because it holds the controller. Moved on:
      // the record itself no longer matches, which is the case this component
      // cannot see, because tldraw culls a shape that leaves the viewport and
      // the run outlives the component that started it.
      if (controller.signal.aborted) return;
      const current = editor.getShape<CodeShape>(shapeId);
      if (!current || current.props.code !== source || current.props.language !== runLanguage) return;

      updateProps({
        output: composeOutput(result) || "(no output)",
        status: result.status,
        executionTimeMs: result.executionTimeMs,
      });
      onOutputReady();
    } finally {
      clearTimeout(coldStartNotice);
      if (activeRunRef.current?.controller === controller) {
        activeRunRef.current = null;
        setIsRunning(false);
        setIsStartingRunner(false);
      }
    }
  }, [
    abandonRun,
    canRun,
    editor,
    language,
    localCode,
    onOutputReady,
    publishSource,
    shapeId,
    updateProps,
    whiteboardToken,
  ]);

  // One place to notice that a run has been outlived by its own cell. `localCode`
  // moves for a local keystroke and for a collaborator's edit alike, so watching
  // it here covers both without either handler having to remember to.
  useEffect(() => {
    const active = activeRunRef.current;
    if (!active) return;
    if (active.source !== localCode || active.language !== language) abandonRun();
  }, [abandonRun, localCode, language]);

  return {
    canRun,
    isRunning,
    isStartingRunner,
    handleRun,
    abandonRun,
  };
}
