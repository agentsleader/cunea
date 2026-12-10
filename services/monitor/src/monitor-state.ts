import { UNKNOWN_POSITION } from '@cunea/shared';
import type { OfflineReason, Position, StreamStatus } from '@cunea/shared';

export interface MonitorConfig {
  tummyReadings: number;
  backReadings: number;
  stallMs: number;
}

export interface MonitorState {
  status: StreamStatus;
  offlineReason: OfflineReason | null;
  position: Position;
  lastFrameMs: number;
  lastReadingMs: number;
  lastProgressAt: number | null;
  tummyCount: number;
  backCount: number;
  armed: boolean;
}

type Input =
  | { type: 'transport-open'; now: number }
  | { type: 'transport-lost' }
  | { type: 'tick'; now: number }
  | { type: 'frame'; frameMs: number; now: number }
  | { type: 'reading'; frameMs: number; position: Position }
  | { type: 'end' };

export const initialState: MonitorState = {
  status: 'ready',
  offlineReason: null,
  position: UNKNOWN_POSITION,
  lastFrameMs: -Infinity,
  lastReadingMs: -Infinity,
  lastProgressAt: null,
  tummyCount: 0,
  backCount: 0,
  armed: true,
};

function offline(state: MonitorState, reason: OfflineReason): MonitorState {
  if (state.status === 'offline') return state;
  return {
    ...state,
    status: 'offline',
    offlineReason: reason,
    position: UNKNOWN_POSITION,
    tummyCount: 0,
    backCount: 0,
  };
}

export function advance(
  state: MonitorState,
  input: Input,
  config: MonitorConfig,
): { state: MonitorState; alert?: true } {
  switch (input.type) {
    case 'transport-open':
      return {
        state: {
          ...state,
          status: state.status === 'offline' ? 'offline' : 'connecting',
          lastFrameMs: -Infinity,
          lastReadingMs: -Infinity,
          lastProgressAt: input.now,
          tummyCount: 0,
          backCount: 0,
        },
      };
    case 'transport-lost':
      return { state: offline(state, 'transport') };
    case 'tick':
      if (state.lastProgressAt !== null && state.status !== 'ended' &&
          input.now - state.lastProgressAt >= config.stallMs) {
        return { state: offline(state, 'stall') };
      }
      return { state };
    case 'frame':
      if (state.status === 'ended' || !Number.isFinite(input.frameMs) || input.frameMs <= state.lastFrameMs) {
        return { state };
      }
      return {
        state: {
          ...state,
          status: 'online',
          offlineReason: null,
          lastFrameMs: input.frameMs,
          lastProgressAt: input.now,
        },
      };
    case 'reading': {
      if (state.status !== 'online' || !Number.isFinite(input.frameMs) ||
          input.frameMs <= state.lastReadingMs || input.frameMs > state.lastFrameMs) {
        return { state };
      }
      const tummyCount = input.position === 'Tummy' ? state.tummyCount + 1 : 0;
      const backCount = input.position === 'Back' ? state.backCount + 1 : 0;
      const confirmedTummy = tummyCount >= config.tummyReadings;
      const alert = state.armed && confirmedTummy;
      const position = input.position === 'Tummy' && !confirmedTummy ? state.position : input.position;
      return {
        state: {
          ...state,
          position,
          lastReadingMs: input.frameMs,
          tummyCount,
          backCount,
          armed: alert ? false : state.armed || backCount >= config.backReadings,
        },
        ...(alert && { alert: true }),
      };
    }
    case 'end':
      return { state: { ...state, status: 'ended' } };
  }
}
