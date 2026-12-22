import { CapabilityError } from '../core/error.js';
import { GeminiLiveSession } from './gemini-live.js';
import { OpenAIRealtimeSession } from './openai-realtime.js';
import type { RealtimeConfig, RealtimeSession } from './types.js';

export function createRealtimeSession( config: RealtimeConfig ): RealtimeSession
{
    const providerId = config.provider.toLowerCase();

    if( providerId === 'gemini' )
    {
        return new GeminiLiveSession( config );
    }

    if( providerId === 'openai' )
    {
        return new OpenAIRealtimeSession( config );
    }

    throw new CapabilityError( config.provider, 'realtime', `Provider '${config.provider}' does not support realtime sessions` );
}

export type {
    RealtimeConfig,
    RealtimeEvent,
    RealtimeModality,
    RealtimeSession,
    WebSocketEventListener,
    WebSocketFactory,
    WebSocketFactoryOptions,
    WebSocketLike
} from './types.js';

export {
    AsyncEventQueue,
    WS_OPEN,
    bindWebSocketEvents,
    decodeBase64,
    encodeBase64,
    extractErrorMessage,
    extractMessageData,
    resolveRealtimeApiKey,
    resolveWebSocket,
    safeParseJson
} from './session.js';

export { GeminiLiveSession } from './gemini-live.js';
export { OpenAIRealtimeSession } from './openai-realtime.js';
