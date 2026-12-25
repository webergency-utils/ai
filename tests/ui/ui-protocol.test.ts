import { describe, it, expect } from 'vitest';
import { Agent } from '../../src/agent/agent.js';
import { CheckpointManager } from '../../src/agent/checkpoint.js';
import { createClientTool } from '../../src/agent/tool.js';
import { MemoryDocStore } from '../../src/storage/document.js';
import { createMockModel } from '../../src/testing/index.js';
import {
    createUIHandler,
    decodeSSE,
    encodeSSE,
    formatWireEvent,
    swarmEventToUIEvent,
    toUIEvents,
    type UIEvent
} from '../../src/ui/index.js';
import type { AgentEvent } from '../../src/agent/events.js';

async function collectUI( events: AsyncIterable<UIEvent> ): Promise<UIEvent[]>
{
    const out: UIEvent[] = [];

    for await ( const ev of events )
    {
        out.push( ev );
    }

    return out;
}

describe( '@webergency-utils/ai/ui protocol', () =>
{
    it( 'maps AgentEvent stream to UIEvent stream and formats both ui and ag-ui wire formats', async () =>
    {
        async function* sampleAgentEvents(): AsyncGenerator<AgentEvent, void>
        {
            yield { type : 'step:start', step : 0 };
            yield { type : 'reasoning:delta', step : 0, delta : 'think' };
            yield { type : 'text:delta', step : 0, delta : 'hello' };
            yield { type : 'tool:call', step : 0, toolCall : { id : 't1', name : 'echo', arguments : { a : 1 } } };
            yield { type : 'tool:progress', step : 0, toolCallId : 't1', name : 'echo', progress : { percent : 50 } };
            yield { type : 'tool:result', step : 0, toolCallId : 't1', name : 'echo', content : 'ok', isError : false };
            yield { type : 'state:snapshot', state : { count : 1 } };
            yield { type : 'state:delta', delta : [ { op : 'replace', path : '/count', value : 2 } ] };
            yield { type : 'activity:snapshot', id : 'a1', kind : 'plan', content : { step : 1 } };
            yield { type : 'activity:delta', id : 'a1', kind : 'plan', delta : [ { op : 'replace', path : '/step', value : 2 } ] };
            yield { type : 'phase:change', step : 0, from : 'plan', to : 'execute', model : 'm2', provider : 'openai', tools : [ 'echo' ] };
            yield { type : 'step:finish', step : 0, toolCalls : 1, finishReason : 'tool_calls' };
            yield {
                type   : 'finish',
                result : { text : 'hello', messages : [], steps : 1, spendUSD : 0, status : 'completed', threadId : 'th1', runId : 'r1' }
            };
        }

        const uiEvents = await collectUI( toUIEvents( sampleAgentEvents(), { threadId : 'th1', runId : 'r1' } ) );
        const types = uiEvents.map( ( e ) => {return e.type;} );

        expect( types ).toContain( 'run:start' );
        expect( types ).toContain( 'reasoning:start' );
        expect( types ).toContain( 'reasoning:end' );
        expect( types ).toContain( 'message:start' );
        expect( types ).toContain( 'message:end' );
        expect( types ).toContain( 'tool:start' );
        expect( types ).toContain( 'tool:args_delta' );
        expect( types ).toContain( 'tool:end' );
        expect( types ).toContain( 'run:finish' );

        // Verify ag-ui wire mapping for every event type.
        const agui = uiEvents.map( ( e ) => {return formatWireEvent( e, 'ag-ui' );} );

        expect( agui.some( ( e ) => {return e.type === 'RUN_STARTED';} ) ).toBe( true );
        expect( agui.some( ( e ) => {return e.type === 'TEXT_MESSAGE_CONTENT';} ) ).toBe( true );
        expect( agui.some( ( e ) => {return e.type === 'TOOL_CALL_ARGS';} ) ).toBe( true );
        expect( agui.some( ( e ) => {return e.type === 'STATE_DELTA';} ) ).toBe( true );
        expect( agui.some( ( e ) => {return e.type === 'ACTIVITY_DELTA';} ) ).toBe( true );
        expect( agui.some( ( e ) => {return e.type === 'CUSTOM';} ) ).toBe( true );
        expect( agui.some( ( e ) => {return e.type === 'RUN_FINISHED';} ) ).toBe( true );
    } );

    it( 'round-trips SSE encode/decode across arbitrary chunk boundaries', async () =>
    {
        const sample: UIEvent[] = [
            { type : 'run:start', threadId : 't1', runId : 'r1' },
            { type : 'message:delta', messageId : 'm1', delta : 'line1\nline2' },
            { type : 'run:finish', threadId : 't1', runId : 'r1', status : 'completed' }
        ];

        async function* source(): AsyncGenerator<UIEvent, void>
        {
            for( const ev of sample ){yield ev;}
        }

        const encoded = encodeSSE( source() );
        const rawBytes = new Uint8Array( await new Response( encoded ).arrayBuffer() );

        // Re-chunk into tiny 7-byte pieces to exercise incremental SSE framing.
        const fragmented = new ReadableStream<Uint8Array>( {
            start( controller )
            {
                for( let i = 0; i < rawBytes.length; i += 7 )
                {
                    controller.enqueue( rawBytes.slice( i, i + 7 ) );
                }

                controller.close();
            }
        } );

        const decoded: UIEvent[] = [];

        for await ( const ev of decodeSSE<UIEvent>( fragmented ) )
        {
            decoded.push( ev );
        }

        expect( decoded ).toEqual( sample );
    } );

    it( 'handles POST run, interrupt, POST resume, and GET reconnect snapshot in createUIHandler', async () =>
    {
        const cm = new CheckpointManager( new MemoryDocStore() );
        const clientTool = createClientTool( { name : 'confirm_ui', description : 'Ask UI', parameters : {} } );
        const model = createMockModel( {
            provider  : 'openai',
            model     : 'gpt-4o',
            responses : [
                { role : 'assistant', content : '', finishReason : 'tool_calls', toolCalls : [ { id : 'c1', name : 'confirm_ui', arguments : { msg : 'ok?' } } ], raw : {} },
                { role : 'assistant', content : 'confirmed!', finishReason : 'stop', raw : {} }
            ]
        } );

        const agent = new Agent( { model, tools : [ clientTool ], checkpointManager : cm } );
        const handler = createUIHandler( agent, { format : 'ag-ui' } );

        // Bad method / invalid requests
        expect( ( await handler( new Request( 'http://local/ui', { method : 'DELETE' } ) ) ).status ).toBe( 405 );
        expect( ( await handler( new Request( 'http://local/ui', { method : 'POST', body : '{bad' } ) ) ).status ).toBe( 400 );
        expect( ( await handler( new Request( 'http://local/ui', { method : 'POST', body : JSON.stringify( {} ) } ) ) ).status ).toBe( 400 );
        expect( ( await handler( new Request( 'http://local/ui', { method : 'POST', body : JSON.stringify( { resume : true } ) } ) ) ).status ).toBe( 400 );
        expect( ( await handler( new Request( 'http://local/ui' ) ) ).status ).toBe( 400 );
        expect( ( await handler( new Request( 'http://local/ui?threadId=missing' ) ) ).status ).toBe( 404 );

        // Start run -> interrupts on client tool
        const res1 = await handler( new Request( 'http://local/ui', {
            method  : 'POST',
            headers : { 'Content-Type' : 'application/json' },
            body    : JSON.stringify( { threadId : 'ui-th-1', input : 'ask user', state : { step : 'init' } } )
        } ) );

        expect( res1.status ).toBe( 200 );
        expect( res1.headers.get( 'content-type' ) ).toContain( 'text/event-stream' );

        const events1: Array<Record<string, unknown>> = [];

        for await ( const ev of decodeSSE<Record<string, unknown>>( res1.body! ) )
        {
            events1.push( ev );
        }

        const interruptEv = events1.find( ( e ) => {return e.outcome === 'interrupt';} );

        expect( interruptEv ).toBeDefined();

        // GET reconnect snapshot as JSON
        const snapJson = await handler( new Request( 'http://local/ui?threadId=ui-th-1', {
            headers : { Accept : 'application/json' }
        } ) );

        expect( snapJson.status ).toBe( 200 );
        const snapBody = await snapJson.json() as Record<string, unknown>;

        expect( snapBody.status ).toBe( 'awaiting_input' );

        // GET reconnect snapshot as SSE
        const snapSse = await handler( new Request( 'http://local/ui?threadId=ui-th-1' ) );
        const snapEvents: Array<Record<string, unknown>> = [];

        for await ( const ev of decodeSSE<Record<string, unknown>>( snapSse.body! ) )
        {
            snapEvents.push( ev );
        }

        expect( snapEvents.some( ( e ) => {return e.type === 'MESSAGES_SNAPSHOT';} ) ).toBe( true );
        expect( snapEvents.some( ( e ) => {return e.type === 'STATE_SNAPSHOT';} ) ).toBe( true );
        expect( snapEvents.some( ( e ) => {return e.outcome === 'interrupt';} ) ).toBe( true );

        // POST resume with client tool result
        const res2 = await handler( new Request( 'http://local/ui', {
            method  : 'POST',
            headers : { 'Content-Type' : 'application/json' },
            body    : JSON.stringify( {
                threadId    : 'ui-th-1',
                toolResults : [ { toolCallId : 'c1', content : 'yes' } ]
            } )
        } ) );

        const events2: Array<Record<string, unknown>> = [];

        for await ( const ev of decodeSSE<Record<string, unknown>>( res2.body! ) )
        {
            events2.push( ev );
        }

        expect( events2.some( ( e ) => {return e.type === 'TEXT_MESSAGE_CONTENT' && e.delta === 'confirmed!';} ) ).toBe( true );
    } );

    it( 'maps SwarmEvent lifecycle changes into keyed activity snapshots', () =>
    {
        expect( swarmEventToUIEvent( { type : 'worker:spawned', name : 'w1', threadId : 't1', model : 'gpt-4o' } )?.type ).toBe( 'activity:snapshot' );
        expect( swarmEventToUIEvent( { type : 'worker:state', name : 'w1', from : 'waiting', to : 'working' } )?.type ).toBe( 'activity:snapshot' );
        expect( swarmEventToUIEvent( { type : 'worker:model_changed', name : 'w1', fromModel : 'a', toModel : 'b' } )?.type ).toBe( 'activity:snapshot' );
        expect( swarmEventToUIEvent( { type : 'worker:blocked', name : 'w1', error : new Error( 'cap' ) } )?.type ).toBe( 'activity:snapshot' );
        expect( swarmEventToUIEvent( { type : 'worker:killed', name : 'w1' } )?.type ).toBe( 'activity:snapshot' );
        expect( swarmEventToUIEvent( {
            type    : 'board:post',
            message : { seq : 1, boardId : 'b', sender : 's', text : 'hi', mentions : [], timestamp : 0 }
        } ) ).toBeNull();
    } );
} );
