import { assertNever, isValidStreamEpoch, STREAM_EPOCH_INITIAL } from "@tesroid/shared";

export type VideoDecoderLifecycleState =
  | {
      readonly kind: "UNCONFIGURED";
      readonly epoch: number;
      readonly gen: number;
      readonly resetSequence: number;
      readonly lastConfigBytes: Uint8Array | null;
    }
  | {
      readonly kind: "PROBING";
      readonly epoch: number;
      readonly gen: number;
      readonly resetSequence: number;
      readonly lastConfigBytes: Uint8Array;
    }
  | {
      readonly kind: "CONFIGURED";
      readonly epoch: number;
      readonly gen: number;
      readonly resetSequence: number;
      readonly lastConfigBytes: Uint8Array;
    }
  | {
      readonly kind: "RECOVERING";
      readonly epoch: number;
      readonly gen: number;
      readonly resetSequence: number;
      readonly lastConfigBytes: Uint8Array | null;
    }
  | {
      readonly kind: "DISPOSED";
      readonly epoch: number;
      readonly gen: number;
      readonly resetSequence: number;
    };

export type VideoDecoderLifecycleEvent =
  | { readonly type: "BEGIN_PROBE"; readonly configBytes: Uint8Array }
  | { readonly type: "PROBE_SUCCEEDED"; readonly probeGen: number }
  | { readonly type: "PROBE_FAILED"; readonly probeGen: number }
  | { readonly type: "DECODER_ERROR"; readonly errorGen: number }
  | { readonly type: "RESET"; readonly newStreamEpoch: number; readonly rebaseline?: boolean }
  | { readonly type: "DISPOSE" };

export function initialVideoDecoderState(): VideoDecoderLifecycleState {
  return {
    kind: "UNCONFIGURED",
    epoch: STREAM_EPOCH_INITIAL,
    gen: 0,
    resetSequence: 0,
    lastConfigBytes: null,
  };
}

export function transitionVideoDecoderState(
  state: VideoDecoderLifecycleState,
  event: VideoDecoderLifecycleEvent,
): VideoDecoderLifecycleState {
  if (state.kind === "DISPOSED") {
    return state;
  }

  switch (event.type) {
    case "BEGIN_PROBE":
      return {
        kind: "PROBING",
        epoch: state.epoch,
        gen: state.gen + 1,
        resetSequence: state.resetSequence,
        lastConfigBytes: event.configBytes,
      };

    case "PROBE_SUCCEEDED":
      if (state.kind !== "PROBING" || state.gen !== event.probeGen) {
        return state;
      }
      return {
        kind: "CONFIGURED",
        epoch: state.epoch,
        gen: state.gen,
        resetSequence: state.resetSequence,
        lastConfigBytes: state.lastConfigBytes,
      };

    case "PROBE_FAILED":
      if (state.kind !== "PROBING" || state.gen !== event.probeGen) {
        return state;
      }
      return {
        kind: "UNCONFIGURED",
        epoch: state.epoch,
        gen: state.gen,
        resetSequence: state.resetSequence,
        lastConfigBytes: state.lastConfigBytes,
      };

    case "DECODER_ERROR":
      if (state.gen !== event.errorGen) {
        return state;
      }
      return {
        kind: "RECOVERING",
        epoch: state.epoch,
        gen: state.gen + 1,
        resetSequence: state.resetSequence,
        lastConfigBytes: state.lastConfigBytes,
      };

    case "RESET": {
      const rebaseline = event.rebaseline === true && isValidStreamEpoch(event.newStreamEpoch);
      const advanced = rebaseline || event.newStreamEpoch > state.epoch;
      return {
        kind: "UNCONFIGURED",
        epoch: advanced ? event.newStreamEpoch : state.epoch,
        gen: state.gen + 1,
        resetSequence: state.resetSequence + 1,
        lastConfigBytes: advanced ? null : state.lastConfigBytes,
      };
    }

    case "DISPOSE":
      return {
        kind: "DISPOSED",
        epoch: state.epoch,
        gen: state.gen + 1,
        resetSequence: state.resetSequence + 1,
      };

    default:
      return assertNever(event);
  }
}
