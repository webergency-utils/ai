import type { ToolCallResult } from '../core/types.js';
import { AIError, ProviderError } from '../core/error.js';
import {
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
import type { RealtimeConfig, RealtimeEvent, RealtimeSession, WebSocketLike } from './types.js';

const DEFAULT_GEMINI_LIVE_URL = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';

export class GeminiLiveSession implements RealtimeSession
{
    public readonly provider : string;
    public readonly model    : string;
    readonly #config         : RealtimeConfig;
    readonly #ws             : WebSocketLike;
    readonly #events         = new AsyncEventQueue<RealtimeEvent>();
    readonly #openPromise    : Promise<void>;
    #resolveOpen!            : () => void;
    #closeEmitted            = false;

    constructor( config: RealtimeConfig )
    {
        this.provider = config.provider;
        this.model = config.model;
        this.#config = config;

        const apiKey = resolveRealtimeApiKey( config, 'GEMINI_API_KEY' );
        const base = config.baseUrl ?? DEFAULT_GEMINI_LIVE_URL;
        const separator = base.includes( '?' ) ? '&' : '?';
        const url = apiKey && !base.includes( 'key=' )
            ? `${base}${separator}key=${encodeURIComponent( apiKey )}`
            : base;

        this.#openPromise = new Promise<void>( ( resolve ) =>
        {
            this.#resolveOpen = resolve;
        } );

        this.#ws = resolveWebSocket( url, {}, config.webSocketFactory );
        bindWebSocketEvents( this.#ws, {
            onOpen    : () => {this.#handleOpen();},
            onMessage : ( event ) => {this.#handleMessage( event );},
            onError   : ( event ) => {this.#handleError( event );},
            onClose   : ( event ) => {this.#handleClose( event );}
        } );
    }

    public async sendText( text: string ): Promise<void>
    {
        await this.#ensureOpen();
        this.#sendJson( {
            clientContent : {
                turns        : [ { role : 'user', parts : [ { text } ] } ],
                turnComplete : true
            }
        } );
    }

    public async sendAudio( audio: Uint8Array, mimeType: string = 'audio/pcm;rate=16000' ): Promise<void>
    {
        await this.#ensureOpen();
        this.#sendJson( {
            realtimeInput : {
                audio : { mimeType, data : encodeBase64( audio ) }
            }
        } );
    }

    public async sendToolResult( result: ToolCallResult ): Promise<void>
    {
        await this.#ensureOpen();
        this.#sendJson( {
            toolResponse : {
                functionResponses : [
                    {
                        id       : result.toolCallId,
                        name     : result.name,
                        response : {
                            result : result.result,
                            ...( result.isError ? { isError : true } : {} )
                        }
                    }
                ]
            }
        } );
    }

    public async interrupt(): Promise<void>
    {
        await this.#ensureOpen();
        this.#sendJson( {
            clientContent : {
                turnComplete : true
            }
        } );
        this.#events.push( { type : 'interrupted' } );
    }

    public events(): AsyncIterable<RealtimeEvent>
    {
        return this.#events;
    }

    public async close(): Promise<void>
    {
        if( this.#closeEmitted ){return;}

        this.#ws.close( 1000, 'client_close' );
        this.#emitClose();
    }

    async #ensureOpen(): Promise<void>
    {
        if( this.#closeEmitted )
        {
            throw new AIError( 'Realtime session is closed', 'REALTIME_CLOSED' );
        }

        if( this.#ws.readyState === WS_OPEN )
        {
            return;
        }

        await this.#openPromise;

        if( this.#closeEmitted || this.#ws.readyState !== WS_OPEN )
        {
            throw new AIError( 'Realtime session is closed', 'REALTIME_CLOSED' );
        }
    }

    #sendJson( payload: Record<string, unknown> ): void
    {
        this.#ws.send( JSON.stringify( payload ) );
    }

    #handleOpen(): void
    {
        const modalities = ( this.#config.modalities ?? [ 'text', 'audio' ] )
            .map( ( modality ) => {return modality.toUpperCase();} );
        const modelName = this.model.startsWith( 'models/' ) ? this.model : `models/${this.model}`;
        const generationConfig: Record<string, unknown> =
            {
                responseModalities : modalities
            };

        if( this.#config.voice )
        {
            generationConfig.speechConfig =
                {
                    voiceConfig :
                        {
                            prebuiltVoiceConfig :
                                {
                                    voiceName : this.#config.voice
                                }
                        }
                };
        }

        const setup: Record<string, unknown> =
            {
                model : modelName,
                generationConfig
            };

        if( this.#config.systemPrompt )
        {
            setup.systemInstruction = { parts : [ { text : this.#config.systemPrompt } ] };
        }

        if( this.#config.tools && this.#config.tools.length > 0 )
        {
            setup.tools = [
                {
                    functionDeclarations : this.#config.tools.map( ( tool ) =>
                    {
                        return {
                            name        : tool.name,
                            description : tool.description,
                            parameters  : tool.parameters
                        };
                    } )
                }
            ];
        }

        if( this.#config.vendorOptions )
        {
            Object.assign( setup, this.#config.vendorOptions );
        }

        this.#sendJson( { setup } );
        this.#resolveOpen();
    }

    #handleMessage( event: unknown ): void
    {
        const text = extractMessageData( event );

        if( text === null ){return;}

        const parsed = safeParseJson( text );

        if( !parsed )
        {
            this.#events.push( {
                type  : 'error',
                error : new AIError( 'Invalid JSON frame from Gemini Live', 'REALTIME_PARSE_ERROR' ),
                raw   : text
            } );

            return;
        }

        if( parsed.setupComplete !== undefined )
        {
            this.#events.push( { type : 'session.ready', raw : parsed } );
        }

        if( parsed.serverContent && typeof parsed.serverContent === 'object' )
        {
            const content = parsed.serverContent as
                {
                    modelTurn?    : { parts? : Array<{ text? : string, inlineData? : { mimeType? : string, data? : string } }> }
                    interrupted?  : boolean
                    turnComplete? : boolean
                };

            for( const part of content.modelTurn?.parts ?? [] )
            {
                if( typeof part.text === 'string' )
                {
                    this.#events.push( { type : 'text.delta', delta : part.text, raw : parsed } );
                }

                if( typeof part.inlineData?.data === 'string' )
                {
                    this.#events.push( {
                        type     : 'audio.delta',
                        audio    : decodeBase64( part.inlineData.data ),
                        mimeType : part.inlineData.mimeType ?? 'audio/pcm;rate=24000',
                        raw      : parsed
                    } );
                }
            }

            if( content.interrupted )
            {
                this.#events.push( { type : 'interrupted', raw : parsed } );
            }

            if( content.turnComplete )
            {
                this.#events.push( { type : 'turn.complete', raw : parsed } );
            }
        }

        if( parsed.toolCall && typeof parsed.toolCall === 'object' )
        {
            const toolCall = parsed.toolCall as { functionCalls? : Array<{ id? : string, name? : string, args? : unknown }> };

            for( const fc of toolCall.functionCalls ?? [] )
            {
                const args = fc.args && typeof fc.args === 'object' && !Array.isArray( fc.args )
                    ? fc.args as Record<string, unknown>
                    : {};

                this.#events.push( {
                    type : 'tool.call',
                    call : {
                        id        : String( fc.id ?? fc.name ?? '' ),
                        name      : String( fc.name ?? '' ),
                        arguments : args
                    },
                    raw : parsed
                } );
            }
        }

        if( parsed.error !== undefined )
        {
            this.#events.push( {
                type  : 'error',
                error : new ProviderError( this.provider, extractErrorMessage( parsed.error ), 500, parsed.error ),
                raw   : parsed
            } );
        }
    }

    #handleError( event: unknown ): void
    {
        const errorValue = event instanceof Error
            ? event
            : new ProviderError( this.provider, extractErrorMessage( event ), 500, event );

        this.#events.push( {
            type  : 'error',
            error : errorValue,
            raw   : event
        } );
    }

    #handleClose( event: unknown ): void
    {
        const closeEvent = event && typeof event === 'object'
            ? event as { code? : number, reason? : string }
            : {};

        this.#emitClose( closeEvent.code, closeEvent.reason );
    }

    #emitClose( code?: number, reason?: string ): void
    {
        if( this.#closeEmitted ){return;}

        this.#closeEmitted = true;
        this.#resolveOpen();
        this.#events.push( {
            type : 'close',
            ...( code !== undefined ? { code } : {} ),
            ...( reason !== undefined ? { reason } : {} )
        } );
        this.#events.close();
    }
}
