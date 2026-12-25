import type { Agent } from '../agent/agent.js';
import { toUIEvents } from './mapper.js';
import { encodeSSE } from './sse.js';
import type { UIEvent, UIHandlerOptions, UIRunRequest } from './types.js';

function jsonResponse( body: unknown, status: number, extraHeaders?: Record<string, string> ): Response
{
    return new Response( JSON.stringify( body ), {
        status,
        headers : {
            'Content-Type' : 'application/json; charset=utf-8',
            ...( extraHeaders ?? {} )
        }
    } );
}

function sseResponse( stream: ReadableStream<Uint8Array>, extraHeaders?: Record<string, string> ): Response
{
    return new Response( stream, {
        status  : 200,
        headers : {
            'Content-Type'  : 'text/event-stream; charset=utf-8',
            'Cache-Control' : 'no-cache, no-transform',
            Connection      : 'keep-alive',
            ...( extraHeaders ?? {} )
        }
    } );
}

function newId( prefix: string ): string
{
    if( typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' )
    {
        return `${prefix}_${crypto.randomUUID()}`;
    }

    return `${prefix}_${Date.now()}_${Math.random().toString( 36 ).slice( 2, 10 )}`;
}

export function createUIHandler(
    agent: Agent,
    options: UIHandlerOptions = {}
): ( request: Request ) => Promise<Response>
{
    const format = options.format ?? 'ui';
    const checkpointManager = options.checkpointManager ?? agent.getCheckpointManager();

    return async ( request: Request ): Promise<Response> =>
    {
        if( request.method === 'GET' )
        {
            const url = new URL( request.url );
            const threadId = url.searchParams.get( 'threadId' );

            if( !threadId )
            {
                return jsonResponse( { error : 'Missing required query parameter: threadId' }, 400, options.headers );
            }

            if( !checkpointManager )
            {
                return jsonResponse( { error : 'No checkpointManager configured for thread snapshots' }, 404, options.headers );
            }

            const checkpoint = await checkpointManager.getLatestCheckpoint( threadId );

            if( !checkpoint )
            {
                return jsonResponse( { error : `No checkpoint found for thread '${threadId}'` }, 404, options.headers );
            }

            const accept = request.headers.get( 'accept' ) ?? '';

            if( accept.includes( 'application/json' ) && !accept.includes( 'text/event-stream' ) )
            {
                return jsonResponse(
                    {
                        threadId : checkpoint.threadId,
                        runId    : checkpoint.runId,
                        status   : checkpoint.status,
                        messages : checkpoint.messages,
                        state    : checkpoint.state,
                        ...( checkpoint.interrupt ? { interrupt : checkpoint.interrupt } : {} )
                    },
                    200,
                    options.headers
                );
            }

            async function* snapshotEvents(): AsyncGenerator<UIEvent, void>
            {
                yield { type : 'messages:snapshot', messages : checkpoint!.messages };
                yield { type : 'state:snapshot', state : checkpoint!.state ?? {} };

                if( checkpoint!.status === 'awaiting_input' && checkpoint!.interrupt )
                {
                    yield {
                        type      : 'run:interrupt',
                        threadId  : checkpoint!.threadId,
                        runId     : checkpoint!.runId,
                        interrupt : checkpoint!.interrupt
                    };
                }
            }

            return sseResponse( encodeSSE( snapshotEvents(), { format, signal : request.signal } ), options.headers );
        }

        if( request.method !== 'POST' )
        {
            return jsonResponse( { error : `Method '${request.method}' not allowed` }, 405, options.headers );
        }

        let body: UIRunRequest;

        try
        {
            body = await request.json() as UIRunRequest;
        }
        catch
        {
            return jsonResponse( { error : 'Invalid JSON request body' }, 400, options.headers );
        }

        if( !body || typeof body !== 'object' )
        {
            return jsonResponse( { error : 'Request body must be a JSON object' }, 400, options.headers );
        }

        const threadId = body.threadId ?? newId( 'thread' );
        const runId = body.runId ?? newId( 'run' );
        const isResume = Boolean( body.resume || ( body.toolResults && body.toolResults.length > 0 ) || ( body.approvals && body.approvals.length > 0 ) );

        if( isResume && !body.threadId )
        {
            return jsonResponse( { error : 'Resuming a run requires threadId' }, 400, options.headers );
        }

        if( !isResume && body.input === undefined )
        {
            return jsonResponse( { error : 'Starting a run requires input' }, 400, options.headers );
        }

        const streamToolArgs = options.streamToolArgs ?? true;
        const agentEvents = isResume
            ? agent.resumeStream( threadId, {
                agentId     : body.agentId,
                phase       : body.phase,
                clientTools : body.clientTools,
                state       : body.state,
                toolResults : body.toolResults,
                approvals   : body.approvals,
                streamToolArgs,
                signal      : request.signal
            } )
            : agent.runStream( body.input!, {
                threadId,
                agentId     : body.agentId,
                phase       : body.phase,
                clientTools : body.clientTools,
                state       : body.state,
                streamToolArgs,
                signal      : request.signal
            } );

        const uiEvents = toUIEvents( agentEvents, { threadId, runId } );

        return sseResponse( encodeSSE( uiEvents, { format, signal : request.signal } ), options.headers );
    };
}
