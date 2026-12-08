import { assertNever, isValidStreamEpoch, STREAM_EPOCH_INITIAL } from "@tesroid/shared";

export type AudioDecoderLifecycleState =
  | {
      readonly kind: "IDLE";
      readonly epoch: number;
      readonly gen: number;
      readonly lastOpusHead: Uint8Array | null;
    }
  | {
      readonly kind: "PROBING";
      readonly epoch: number;
      readonly gen: number;
      readonly lastOpusHead: Uint8Array;
    }
  | {
      readonly kind: "CONFIGURED";
      readonly epoch: number;
      readonly gen: number;
      readonly lastOpusHead: Uint8Array;
    };

export type AudioDecoderLifecycleEvent =
  | { readonly type: "BEGIN_PROBE"; readonly opusHead: Uint8Array }
  | { readonly type: "PROBE_SUCCEEDED"; readonly probeGen: number }
  | { readonly type: "PROBE_FAILED"; readonly probeGen: number }
  | { readonly type: "DECODER_ERROR"; readonly errorGen: number }
  | { readonly type: "RESET"; readonly newStreamEpoch: number; readonly rebaseline?: boolean };

export function initialAudioDecoderState(): AudioDecoderLifecycleState {
  return {
    kind: "IDLE",
    epoch: STREAM_EPOCH_INITIAL,
    gen: 0,
    lastOpusHead: null,
  };
}

export function transitionAudioDecoderState(
  state: AudioDecoderLifecycleState,
  event: AudioDecoderLifecycleEvent,
): AudioDecoderLifecycleState {
  switch (event.type) {
    case "BEGIN_PROBE":
      return {
        kind: "PROBING",
        epoch: state.epoch,
        gen: state.gen + 1,
        lastOpusHead: event.opusHead,
      };

    case "PROBE_SUCCEEDED":
      if (state.kind !== "PROBING" || state.gen !== event.probeGen) {
        return state;
      }
      return {
        kind: "CONFIGURED",
        epoch: state.epoch,
        gen: state.gen,
        lastOpusHead: state.lastOpusHead,
      };

    case "PROBE_FAILED":
      if (state.kind !== "PROBING" || state.gen !== event.probeGen) {
        return state;
      }
      return {
        kind: "IDLE",
        epoch: state.epoch,
        gen: state.gen,
        lastOpusHead: state.lastOpusHead,
      };

    case "DECODER_ERROR":
      if (state.gen !== event.errorGen) {
        return state;
      }
      return {
        kind: "IDLE",
        epoch: state.epoch,
        gen: state.gen,
        lastOpusHead: state.lastOpusHead,
      };

    case "RESET": {
      const rebaseline = event.rebaseline === true && isValidStreamEpoch(event.newStreamEpoch);
      const nextEpoch = rebaseline
        ? event.newStreamEpoch
        : Math.max(event.newStreamEpoch, state.epoch);
      return {
        kind: "IDLE",
        epoch: nextEpoch,
        gen: state.gen + 1,
        lastOpusHead: rebaseline ? null : state.lastOpusHead,
      };
    }

    default:
      return assertNever(event);
  }
}
