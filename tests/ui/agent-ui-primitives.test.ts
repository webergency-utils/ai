import { describe, it, expect } from 'vitest';
import { Agent } from '../../src/agent/agent.js';
import { CheckpointManager } from '../../src/agent/checkpoint.js';
import { createClientTool, createTool } from '../../src/agent/tool.js';
import type { AgentEvent } from '../../src/agent/events.js';
import { MemoryDocStore } from '../../src/storage/document.js';
import { createMockModel } from '../../src/testing/index.js';
import { AIError, InvalidInputError } from '../../src/core/error.js';
import type { LanguageModel } from '../../src/core/protocol.js';
import type { ModelStreamChunk } from '../../src/core/types.js';

describe( 'Agent UI primitives (streaming tool args, client tools, approvals, state, activities)', () =>
{
    it( 'emits incremental tool:call_start / tool:call_delta / tool:call_end when streamToolArgs is true', async () =>
    {
        let step = 0;
        const model: LanguageModel = {
            provider : 'openai',
            model    : 'gpt-4o',
            async generate()
            {
                throw new Error( 'unused' );
            },
            async* stream(): AsyncIterable<ModelStreamChunk>
            {
                if( step++ === 0 )
                {
                    yield { deltaContent : '', deltaToolCall : { index : 0, id : 'tc_1', name : 'write_file', arguments : '{"path":"a.ts",' } };
                    yield { deltaContent : '', deltaToolCall : { index : 0, arguments : '"content":"hi"}' } };
                    yield { deltaContent : '', finishReason : 'tool_calls' };

                    return;
                }

                yield { deltaContent : 'Done', finishReason : 'stop' };
            }
        };

        const writeFile = createTool( {
            name        : 'write_file',
            description : 'Write a file',
            parameters  : {},
            execute     : async () => 'ok'
        } );

        const agent = new Agent( { model, tools : [ writeFile ], streamToolArgs : true } );
        const events: AgentEvent[] = [];

        for await ( const ev of agent.runStream( 'write it' ) )
        {
            events.push( ev );
        }

        const types = events.map( ( e ) => {return e.type;} );

        expect( types ).toContain( 'tool:call_start' );
        expect( types ).toContain( 'tool:call_delta' );
        expect( types ).toContain( 'tool:call_end' );

        const deltas = events.filter( ( e ) => {return e.type === 'tool:call_delta';} );

        expect( deltas.map( ( d ) => {return d.delta;} ).join( '' ) ).toBe( '{"path":"a.ts","content":"hi"}' );
    } );

    it( 'pauses on client tool calls, checkpoints awaiting_input, and resumes with client toolResults', async () =>
    {
        const cm = new CheckpointManager( new MemoryDocStore() );
        const model = createMockModel( {
            provider  : 'openai',
            model     : 'gpt-4o',
            responses : [
                {
                    role         : 'assistant',
                    content      : 'Opening modal...',
                    finishReason : 'tool_calls',
                    toolCalls    : [
                        { id : 'srv_1', name : 'server_echo', arguments : { text : 'hi' } },
                        { id : 'cli_1', name : 'pick_file', arguments : { filter : '*.ts' } }
                    ],
                    raw : {}
                },
                {
                    role         : 'assistant',
                    content      : 'Selected index.ts',
                    finishReason : 'stop',
                    raw          : {}
                }
            ]
        } );

        const serverEcho = createTool<{ text : string }, string>( {
            name        : 'server_echo',
            description : 'Echo on server',
            parameters  : {},
            execute     : async ( args ) => `echo:${args.text}`
        } );
        const clientTool = createClientTool( {
            name        : 'pick_file',
            description : 'Open native picker',
            parameters  : {}
        } );

        await expect( clientTool.run( {} ) ).rejects.toThrow( AIError );
        expect( () => createTool( { name : 'bad', description : 'bad', parameters : {} } ) ).toThrow( InvalidInputError );

        const agent = new Agent( { model, tools : [ serverEcho, clientTool ], checkpointManager : cm } );
        const paused = await agent.run( 'pick a file', { threadId : 'ui-client-1' } );

        expect( paused.status ).toBe( 'awaiting_input' );
        expect( paused.interrupt?.kind ).toBe( 'client_tool' );
        expect( paused.interrupt?.toolCalls.map( ( t ) => {return t.id;} ) ).toEqual( [ 'cli_1' ] );

        // Calling run() while awaiting_input refuses until resumed or abandoned.
        await expect( agent.run( 'more', { threadId : 'ui-client-1' } ) ).rejects.toThrow( /awaiting_input/ );

        // Resume with no tool result still pauses.
        const stillPaused = await agent.resume( 'ui-client-1', { toolResults : [] } );

        expect( stillPaused.status ).toBe( 'awaiting_input' );

        // Resume with the client tool result completes the turn.
        const done = await agent.resume( 'ui-client-1', {
            toolResults : [ { toolCallId : 'cli_1', content : 'src/index.ts' } ]
        } );

        expect( done.status ).toBe( 'completed' );
        expect( done.text ).toBe( 'Selected index.ts' );
    } );

    it( 'pauses on requireApproval tools and supports both approve and deny', async () =>
    {
        const cm = new CheckpointManager( new MemoryDocStore() );
        let deleted = 0;

        const deleteItem = createTool<{ id : string }, string>( {
            name            : 'delete_item',
            description     : 'Dangerous delete',
            parameters      : {},
            requireApproval : true,
            execute         : async ( args ) =>
            {
                deleted += 1;

                return `deleted:${args.id}`;
            }
        } );

        const model = createMockModel( {
            provider  : 'openai',
            model     : 'gpt-4o',
            responses : [
                { role : 'assistant', content : '', finishReason : 'tool_calls', toolCalls : [ { id : 'd1', name : 'delete_item', arguments : { id : '1' } } ], raw : {} },
                { role : 'assistant', content : 'okay skipped', finishReason : 'stop', raw : {} },
                { role : 'assistant', content : '', finishReason : 'tool_calls', toolCalls : [ { id : 'd2', name : 'delete_item', arguments : { id : '2' } } ], raw : {} },
                { role : 'assistant', content : 'deleted 2', finishReason : 'stop', raw : {} }
            ]
        } );

        const agent = new Agent( { model, tools : [ deleteItem ], checkpointManager : cm } );

        // Deny flow
        const firstPause = await agent.run( 'delete 1', { threadId : 'approval-t' } );

        expect( firstPause.status ).toBe( 'awaiting_input' );
        expect( firstPause.interrupt?.kind ).toBe( 'approval' );

        const denied = await agent.resume( 'approval-t', {
            approvals : [ { toolCallId : 'd1', approved : false, reason : 'unsafe' } ]
        } );

        expect( denied.status ).toBe( 'completed' );
        expect( deleted ).toBe( 0 );

        // Approve flow
        const secondPause = await agent.run( 'delete 2', { threadId : 'approval-t' } );

        expect( secondPause.status ).toBe( 'awaiting_input' );

        const approved = await agent.resume( 'approval-t', {
            approvals : [ { toolCallId : 'd2', approved : true, arguments : { id : '2b' } } ]
        } );

        expect( approved.status ).toBe( 'completed' );
        expect( deleted ).toBe( 1 );
        expect( approved.messages.some( ( m ) => {return m.content === 'deleted:2b';} ) ).toBe( true );
    } );

    it( 'emits reactive state:snapshot, state:delta, activity:snapshot, and activity:delta events', async () =>
    {
        const statefulTool = createTool( {
            name        : 'update_plan',
            description : 'Update plan state',
            parameters  : {},
            execute     : async ( _args, _ctx, opts ) =>
            {
                expect( opts?.getState?.() ).toEqual( { step : 0 } );
                opts?.setState?.( { step : 1, items : [ 'lint' ] } );
                opts?.patchState?.( [ { op : 'add', path : '/items/-', value : 'test' } ] );
                opts?.emitActivity?.( { id : 'plan', kind : 'checklist', content : { done : 0, total : 2 } } );
                opts?.emitActivity?.( { id : 'plan', kind : 'checklist', content : { done : 1, total : 2 } } );
                opts?.emitActivity?.( { id : 'plan', kind : 'checklist', content : { done : 2, total : 2 }, replace : true } );

                return 'updated';
            }
        } );

        const model = createMockModel( {
            provider  : 'openai',
            model     : 'gpt-4o',
            responses : [
                { role : 'assistant', content : '', finishReason : 'tool_calls', toolCalls : [ { id : 's1', name : 'update_plan', arguments : {} } ], raw : {} },
                { role : 'assistant', content : 'all set', finishReason : 'stop', raw : {} }
            ]
        } );

        const agent = new Agent( { model, tools : [ statefulTool ] } );
        const events: AgentEvent[] = [];

        for await ( const ev of agent.runStream( 'plan', { state : { step : 0 } } ) )
        {
            events.push( ev );
        }

        expect( events.some( ( e ) => {return e.type === 'state:snapshot';} ) ).toBe( true );
        expect( events.filter( ( e ) => {return e.type === 'state:delta';} ) ).toHaveLength( 2 );
        expect( events.filter( ( e ) => {return e.type === 'activity:snapshot';} ) ).toHaveLength( 2 );
        expect( events.filter( ( e ) => {return e.type === 'activity:delta';} ) ).toHaveLength( 1 );

        const finish = events.find( ( e ) => {return e.type === 'finish';} );

        expect( finish?.type === 'finish' && finish.result.state ).toEqual( { step : 1, items : [ 'lint', 'test' ] } );
    } );
} );
