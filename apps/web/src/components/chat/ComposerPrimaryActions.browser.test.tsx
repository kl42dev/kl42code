import "~/index.css";

import type { ComponentProps } from "react";
import {
  resolveComposerDeliveryState,
  type ComposerDeliveryStateInput,
} from "@t3tools/client-runtime/state/composer-dispatch";
import { expect, it, vi } from "vite-plus/test";
import { act, fakeTimers, render } from "../../../test/render";

vi.mock("~/hooks/useSettings", () => ({
  useEnvironmentIdentificationMode: () => "none",
  useClientSettings: () => false,
}));
vi.mock("../SidebarStageBackdrop", () => ({
  StageBackdropButtonArt: () => null,
  useSidebarStageBackdropVariant: () => null,
}));

import { ComposerPrimaryActions, useStopPhase } from "./ComposerPrimaryActions";

type FixtureProps = Omit<
  ComponentProps<typeof ComposerPrimaryActions>,
  "deliveryState" | "stopPhase" | "onInterrupt"
> &
  ComposerDeliveryStateInput & { runId?: string | null; onInterrupt: () => Promise<boolean> };

function ActionsFixture({ onInterrupt, runId = null, ...props }: FixtureProps) {
  const [stopPhase, requestStop] = useStopPhase({
    threadKey: "thread",
    runId,
    canOperateThread: props.canOperateThread,
    canInterrupt: props.canInterrupt,
    onInterrupt,
  });
  return (
    <ComposerPrimaryActions
      {...props}
      deliveryState={resolveComposerDeliveryState({
        ...props,
        stopPending: stopPhase === "pending" || stopPhase === "timedOut",
      })}
      stopPhase={stopPhase}
      onInterrupt={requestStop}
    />
  );
}

function setup() {
  return {
    compact: true,
    canOperateThread: true,
    pendingAction: null,
    running: true,
    canInterrupt: true,
    canResume: false,
    isSendBusy: false,
    sendDisabledReason: null,
    isEnvironmentUnavailable: false,
    isPreparingWorktree: false,
    hasSendableContent: false,
    onPreviousPendingQuestion: vi.fn(),
    onInterrupt: vi.fn(async () => true),
    onResume: vi.fn(),
    onSubmitMessage: vi.fn(),
  } satisfies FixtureProps;
}

it.each(["resume", "draft", "question"] as const)(
  "keeps repeat Stop clicks from reaching the action that replaces it (%s)",
  async (mode) => {
    const props = setup();
    const submit = vi.fn();
    const pendingAction =
      mode === "question"
        ? {
            questionIndex: 0,
            isLastQuestion: true,
            canAdvance: true,
            isResponding: false,
            isComplete: true,
          }
        : null;
    const view = (overrides: Partial<FixtureProps> = {}) => (
      <form
        style={{ display: "flex", justifyContent: "flex-end", width: "400px" }}
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <ActionsFixture {...props} pendingAction={pendingAction} {...overrides} />
      </form>
    );
    await using screen = await render(view());
    using _timers = fakeTimers();
    const stop = screen
      .getByRole("button", { name: "Stop generation" })
      .element() as HTMLButtonElement;
    const { x, y, width, height } = stop.getBoundingClientRect();
    const target = () =>
      document.elementFromPoint(x + width / 2, y + height / 2)?.closest("button");
    await act(() => stop.click());
    await act(() =>
      (
        screen.getByRole("button", { name: "Stopping", exact: true }).element() as HTMLButtonElement
      ).click(),
    );
    expect(screen.getByRole("button", { name: "Stopping", exact: true }).element()).toBeDisabled();
    expect(props.onInterrupt).toHaveBeenCalledTimes(1);
    await screen.rerender(
      view({
        running: false,
        canInterrupt: false,
        canResume: true,
        hasSendableContent: mode === "draft",
      }),
    );
    const action = { resume: "Resume thread", draft: "Submit message", question: "Submit" }[mode];
    expect(screen.getByRole("button", { name: "Stop generation" }).query()).toBeNull();
    expect(target()).toBe(screen.getByRole("button", { name: action, exact: true }).element());
    await act(() => {
      for (let i = 0; i < 20; i++) target()?.click();
    });
    await act(() => vi.advanceTimersByTime(499));
    await act(() => target()?.click());
    expect(props.onResume).not.toHaveBeenCalled();
    expect(props.onSubmitMessage).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTime(1));
    await act(() => target()?.click());
    expect(
      { resume: props.onResume, draft: props.onSubmitMessage, question: submit }[mode],
    ).toHaveBeenCalledTimes(1);
    await screen.rerender(view());
    expect(screen.getByRole("button", { name: "Stop generation" }).element()).toBeEnabled();
  },
);

it("allows retry after ten seconds and keeps a late failure from clearing the retry", async () => {
  const props = setup();
  const firstStop = Promise.withResolvers<boolean>();
  props.onInterrupt.mockReturnValueOnce(firstStop.promise);
  await using screen = await render(<ActionsFixture {...props} />);
  using _timers = fakeTimers();
  await act(() =>
    (
      screen.getByRole("button", { name: "Stop generation" }).element() as HTMLButtonElement
    ).click(),
  );
  await act(() => vi.advanceTimersByTime(9_999));
  expect(screen.getByRole("button", { name: "Stopping", exact: true }).element()).toBeDisabled();
  await act(() => vi.advanceTimersByTime(1));
  await act(() =>
    (
      screen.getByRole("button", { name: "Stop generation" }).element() as HTMLButtonElement
    ).click(),
  );
  await act(() => firstStop.resolve(false));
  expect(screen.getByRole("button", { name: "Stopping", exact: true }).element()).toBeDisabled();
  await screen.rerender(
    <ActionsFixture {...props} running={false} canInterrupt={false} canResume />,
  );
  await act(() =>
    (screen.getByRole("button", { name: "Resume thread" }).element() as HTMLButtonElement).click(),
  );
  expect(props.onInterrupt).toHaveBeenCalledTimes(2);
  expect(props.onResume).not.toHaveBeenCalled();
});

it("keeps Stop pending while permission is temporarily unavailable", async () => {
  const props = setup();
  await using screen = await render(<ActionsFixture {...props} />);
  await act(() =>
    (
      screen.getByRole("button", { name: "Stop generation" }).element() as HTMLButtonElement
    ).click(),
  );
  await screen.rerender(
    <ActionsFixture {...props} canOperateThread={false} canInterrupt={false} />,
  );
  await screen.rerender(<ActionsFixture {...props} />);
  await expect
    .element(screen.getByRole("button", { name: "Stopping", exact: true }))
    .toBeDisabled();
  expect(props.onInterrupt).toHaveBeenCalledTimes(1);
});

it("keeps a pending stop when the run id clears and resets it for a different run", async () => {
  const props = setup();
  await using screen = await render(<ActionsFixture {...props} runId="first" />);
  await act(() =>
    (
      screen.getByRole("button", { name: "Stop generation" }).element() as HTMLButtonElement
    ).click(),
  );
  await screen.rerender(<ActionsFixture {...props} runId={null} />);
  expect(screen.getByRole("button", { name: "Stopping", exact: true }).element()).toBeDisabled();
  await screen.rerender(<ActionsFixture {...props} runId="second" />);
  expect(screen.getByRole("button", { name: "Stop generation" }).element()).toBeEnabled();
});

it("keeps Stop beside Send while running and filters the delivery menu by provider capabilities", async () => {
  const onSelectDeliveryMode = vi.fn();
  const base = {
    ...setup(),
    hasSendableContent: true,
    activeTurnDefault: "steer" as const,
    activeRunStatus: "running" as const,
    providerTurnRunning: true,
    onSelectDeliveryMode,
  };
  const nativeSteeringCaps = {
    supportsActiveSteering: true,
    supportsInterrupt: true,
    supportsSteeringByInterruptRestart: true,
    supportsQueuedMessages: true,
  };
  const noNativeSteeringCaps = {
    supportsActiveSteering: false,
    supportsInterrupt: true,
    supportsSteeringByInterruptRestart: true,
    supportsQueuedMessages: true,
  };

  await using screen = await render(
    <ActionsFixture {...base} turnCapabilities={nativeSteeringCaps} />,
  );

  // Stop stays visible beside Send while a run is active and the composer has content.
  await expect.element(screen.getByRole("button", { name: "Stop generation" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Steer message" })).toBeVisible();

  // Open the delivery menu: all three options appear for a steering-capable provider.
  await act(() =>
    (
      screen.getByRole("button", { name: "Delivery mode: Steer" }).element() as HTMLButtonElement
    ).click(),
  );
  await expect.element(screen.getByRole("menuitemradio", { name: /Queue/ })).toBeVisible();
  await expect.element(screen.getByRole("menuitemradio", { name: /Steer/ })).toBeVisible();
  await expect
    .element(screen.getByRole("menuitemradio", { name: /Interrupt and send/ }))
    .toBeVisible();

  // Selecting "Interrupt and send" invokes the per-thread override callback.
  await act(() =>
    (
      screen.getByRole("menuitemradio", { name: /Interrupt and send/ }).element() as HTMLElement
    ).click(),
  );
  expect(onSelectDeliveryMode).toHaveBeenCalledWith("restart");

  // Applying the override updates the send button to Interrupt and send while Stop stays visible.
  await screen.rerender(
    <ActionsFixture {...base} turnCapabilities={nativeSteeringCaps} threadOverride="restart" />,
  );
  await expect.element(screen.getByRole("button", { name: "Interrupt and send" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Stop generation" })).toBeVisible();

  // Without native steering (e.g. fx / ACP Registry), Steer is omitted and default falls back to Queue.
  await screen.rerender(<ActionsFixture {...base} turnCapabilities={noNativeSteeringCaps} />);
  await expect.element(screen.getByRole("button", { name: "Queue message" })).toBeVisible();
  await act(() =>
    (
      screen.getByRole("button", { name: "Delivery mode: Queue" }).element() as HTMLButtonElement
    ).click(),
  );
  await expect.element(screen.getByRole("menuitemradio", { name: /Queue/ })).toBeVisible();
  await expect
    .element(screen.getByRole("menuitemradio", { name: /Interrupt and send/ }))
    .toBeVisible();
  expect(screen.getByRole("menuitemradio", { name: /Steer/ }).query()).toBeNull();
});

it("keeps Resume visible and disabled with its recovery reason while keeping Stop available", async () => {
  const props = setup();
  const reason = "The saved secret reference did not return a usable API key.";
  await using screen = await render(
    <ActionsFixture
      {...props}
      running={false}
      canInterrupt={false}
      canResume={false}
      resumeBlockedReason={reason}
    />,
  );

  const resume = screen.getByRole("button", { name: new RegExp(`Resume thread.*${reason}`) });
  await expect.element(resume).toBeVisible();
  await expect.element(resume).toBeDisabled();
  expect(props.onResume).not.toHaveBeenCalled();

  await screen.rerender(
    <ActionsFixture
      {...props}
      running={false}
      canInterrupt={true}
      canResume={false}
      resumeBlockedReason={reason}
    />,
  );
  await expect.element(screen.getByRole("button", { name: "Stop generation" })).toBeEnabled();
});
