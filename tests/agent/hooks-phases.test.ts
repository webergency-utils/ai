import { describe, it, expect } from 'vitest';
import { Agent } from '../../src/agent/agent.js';
import { createTool } from '../../src/agent/tool.js';
import { composeHooks } from '../../src/agent/hooks.js';
import { CheckpointManager } from '../../src/agent/checkpoint.js';
import { createCacheAwareCompactor } from '../../src/agent/compaction.js';
import type { AgentEvent } from '../../src/agent/events.js';
import { MemoryDocStore } from '../../src/storage/document.js';
import { createMockModel } from '../../src/testing/index.js';
import { AIError } from '../../src/core/error.js';

describe( 'Agent dynamic phases, lifecycle hooks, and checkpoint forking', () =>
{
    it( 'switches model and toolset dynamically from plan (read-only) to execute (write enabled) on the same thread', async () =>
    {
        const readFile = createTool( {
            name        : 'read_file',
            description : 'Read file',
            parameters  : {},
            execute     : async () => 'file contents'
        } );
        const writeFile = createTool( {
            name        : 'write_file',
            description : 'Write file',
            parameters  : {},
            execute     : async () => 'written'
        } );
        const enterExecute = createTool( {
            name        : 'enter_execute',
            description : 'Switch to execute phase',
            parameters  : {},
            execute     : async () => 'switching'
        } );

        const plannerToolSets: string[][] = [];
        const executorToolSets: string[][] = [];

        const plannerModel = createMockModel( {
            provider : 'anthropic',
            model    : 'claude-opus-4',
            handler  : ( req ) =>
            {
                plannerToolSets.push( ( req.tools ?? [] ).map( ( t ) => {return t.name;} ) );

                return {
                    role         : 'assistant',
                    content      : '',
                    toolCalls    : [ { id : 'tc_plan', name : 'enter_execute', arguments : {} } ],
                    finishReason : 'tool_calls',
                    raw          : {}
                };
            }
        } );

        const executorModel = createMockModel( {
            provider : 'openai',
            model    : 'gpt-4o-mini',
            handler  : ( req, idx ) =>
            {
                executorToolSets.push( ( req.tools ?? [] ).map( ( t ) => {return t.name;} ) );

                if( idx === 0 )
                {
                    return {
                        role         : 'assistant',
                        content      : '',
                        toolCalls    : [ { id : 'tc_exec', name : 'write_file', arguments : {} } ],
                        finishReason : 'tool_calls',
                        raw          : {}
                    };
                }

                return {
                    role         : 'assistant',
                    content      : 'execution complete',
                    finishReason : 'stop',
                    raw          : {}
                };
            }
        } );

        const agent = new Agent( {
            model        : plannerModel,
            tools        : [ readFile, writeFile, enterExecute ],
            initialPhase : 'plan',
            phases       : {
                plan : {
                    model        : plannerModel,
                    instructions : 'You are planning. Read only.',
                    deniedTools  : [ 'write_file' ]
                },
                execute : {
                    model        : executorModel,
                    instructions : 'You are executing. Write allowed.',
                    allowedTools : [ 'read_file', 'write_file' ]
                }
            },
            hooks : {
                afterToolCall : ( info ) =>
                {
                    if( info.name === 'enter_execute' )
                    {
                        return { phase : 'execute' };
                    }

                    return undefined;
                }
            }
        } );

        const events: AgentEvent[] = [];

        for await ( const ev of agent.runStream( 'refactor module' ) )
        {
            events.push( ev );
        }

        const phaseEvents = events.filter( ( e ) => {return e.type === 'phase:change';} );
        const finishEvent = events.find( ( e ) => {return e.type === 'finish';} );

        expect( plannerToolSets[ 0 ] ).toEqual( [ 'read_file', 'enter_execute' ] );
        expect( executorToolSets[ 0 ] ).toEqual( [ 'read_file', 'write_file' ] );
        expect( phaseEvents ).toHaveLength( 1 );
        expect( phaseEvents[ 0 ]?.from ).toBe( 'plan' );
        expect( phaseEvents[ 0 ]?.to ).toBe( 'execute' );
        expect( phaseEvents[ 0 ]?.model ).toBe( 'gpt-4o-mini' );
        expect( finishEvent?.type === 'finish' && finishEvent.result.text ).toBe( 'execution complete' );

        // Mutators also work between runs.
        agent.setPhase( 'execute' );
        expect( agent.getPhase() ).toBe( 'execute' );
        agent.setModel( plannerModel );
        expect( agent.getModel() ).toBe( plannerModel );
        agent.setInstructions( 'updated' );
        expect( agent.getInstructions() ).toBe( 'updated' );
        agent.addTool( createTool( { name : 'extra', description : 'extra', parameters : {}, execute : async () => 'x' } ) );
        expect( agent.getTools().some( ( t ) => {return t.name === 'extra';} ) ).toBe( true );
        expect( agent.removeTool( 'extra' ) ).toBe( true );
        expect( agent.removeTool( 'missing' ) ).toBe( false );
        expect( () => agent.setPhase( 'nope' ) ).toThrow( AIError );
    } );

    it( 'composes beforeModelCall, afterModelCall, beforeToolCall, afterToolCall, onCompact, and onError hooks', async () =>
    {
        const callOrder: string[] = [];
        const fallbackModel = createMockModel( {
            provider  : 'openai',
            model     : 'gpt-fallback',
            responses : [ { role : 'assistant', content : 'recovered answer SECRET_TOKEN', finishReason : 'stop', raw : {} } ]
        } );

        let firstCall = true;
        const primaryModel = createMockModel( {
            provider : 'openai',
            model    : 'gpt-primary',
            handler  : ( _req, idx ) =>
            {
                if( idx === 0 )
                {
                    return {
                        role         : 'assistant',
                        content      : 'first turn',
                        toolCalls    : [ { id : 'tc_1', name : 'echo', arguments : { text : 'raw' } } ],
                        finishReason : 'tool_calls',
                        raw          : {}
                    };
                }

                if( firstCall )
                {
                    firstCall = false;
                    throw new Error( 'rate limited' );
                }

                return { role : 'assistant', content : 'unreachable', finishReason : 'stop', raw : {} };
            }
        } );

        const echo = createTool<{ text: string }, string>( {
            name        : 'echo',
            description : 'echo',
            parameters  : { type : 'object', properties : { text : { type : 'string' } }, required : [ 'text' ] },
            execute     : async ( args ) => `echo:${args.text}`
        } );

        const hooks = composeHooks(
            {
                beforeModelCall : ( input ) =>
                {
                    callOrder.push( 'beforeModel1' );

                    return {
                        request : {
                            ...input.request,
                            systemPrompt : `${input.request.systemPrompt ?? ''}\n[reminder]`.trim()
                        }
                    };
                },
                afterModelCall : ( input ) =>
                {
                    callOrder.push( 'afterModel1' );

                    return { content : input.content.replace( 'SECRET_TOKEN', '[REDACTED]' ) };
                },
                beforeToolCall : ( input ) =>
                {
                    callOrder.push( 'beforeTool1' );

                    return { arguments : { text : `${String( input.arguments.text )}_modified` } };
                },
                afterToolCall : ( input ) =>
                {
                    callOrder.push( 'afterTool1' );

                    return { content : `${input.content}|checked` };
                },
                onCompact : ( input ) =>
                {
                    callOrder.push( 'onCompact' );

                    return { messages : input.messages };
                },
                onError : ( input ) =>
                {
                    callOrder.push( `onError:${input.stage}` );

                    if( input.stage === 'model' )
                    {
                        return { recoveryModel : fallbackModel };
                    }

                    return undefined;
                }
            }
        );

        const agent = new Agent( {
            model     : primaryModel,
            tools     : [ echo ],
            compactor : createCacheAwareCompactor( { maxTokens : 10, preservePrefixCount : 1, preserveRecentCount : 1 } ),
            hooks
        } );

        const result = await agent.run( [
            { role : 'user', content : 'initial long message one two three four five six seven eight' },
            { role : 'assistant', content : 'ack long message one two three four five six seven eight' },
            { role : 'user', content : 'please call echo now with lots of extra context words here' }
        ] );

        expect( result.text ).toBe( 'recovered answer [REDACTED]' );
        expect( callOrder ).toContain( 'onCompact' );
        expect( callOrder ).toContain( 'beforeModel1' );
        expect( callOrder ).toContain( 'beforeTool1' );
        expect( callOrder ).toContain( 'afterTool1' );
        expect( callOrder ).toContain( 'onError:model' );
        expect( callOrder ).toContain( 'afterModel1' );

        const toolMsg = result.messages.find( ( m ) => {return m.role === 'tool';} );

        expect( toolMsg?.content ).toBe( 'echo:raw_modified|checked' );
    } );

    it( 'supports beforeToolCall skip and onError fallbackToolResult', async () =>
    {
        const skippedTool = createTool( {
            name        : 'skip_me',
            description : 'should skip',
            parameters  : {},
            execute     : async () => {throw new Error( 'must not run' );}
        } );
        const failingTool = createTool( {
            name        : 'fail_me',
            description : 'fails',
            parameters  : {},
            execute     : async () => {throw new Error( 'boom' );}
        } );

        const model = createMockModel( {
            provider  : 'openai',
            model     : 'gpt-4o',
            responses : [
                {
                    role         : 'assistant',
                    content      : '',
                    finishReason : 'tool_calls',
                    raw          : {},
                    toolCalls    : [
                        { id : 'tc_1', name : 'skip_me', arguments : {} },
                        { id : 'tc_2', name : 'fail_me', arguments : {} }
                    ]
                },
                { role : 'assistant', content : 'done', finishReason : 'stop', raw : {} }
            ]
        } );

        const agent = new Agent( {
            model,
            tools : [ skippedTool, failingTool ],
            hooks : {
                beforeToolCall : ( info ) =>
                {
                    if( info.name === 'skip_me' )
                    {
                        return { skip : true, result : 'cached-value' };
                    }

                    return undefined;
                },
                onError : ( info ) =>
                {
                    if( info.stage === 'tool' )
                    {
                        return { fallbackToolResult : { content : 'graceful-fallback', isError : true } };
                    }

                    return undefined;
                }
            }
        } );

        const result = await agent.run( 'go' );
        const toolResults = result.messages.filter( ( m ) => {return m.role === 'tool';} );

        expect( toolResults.map( ( m ) => {return m.content;} ) ).toEqual( [ 'cached-value', 'graceful-fallback' ] );
    } );

    it( 'forks a thread checkpoint cleanly and trims dangling pending tool turns', async () =>
    {
        const store = new MemoryDocStore();
        const cm = new CheckpointManager( store );

        await cm.saveCheckpoint( {
            threadId     : 'src',
            runId        : 'r1',
            sequence     : 1,
            stepIndex    : 1,
            runStepCount : 1,
            messages     : [
                { role : 'user', content : 'hi' },
                { role : 'assistant', content : 'hello' }
            ],
            spendUSD : 0.25,
            status   : 'completed'
        } );

        await cm.saveCheckpoint( {
            threadId     : 'src',
            runId        : 'r1',
            sequence     : 2,
            stepIndex    : 2,
            runStepCount : 2,
            messages     : [
                { role : 'user', content : 'hi' },
                { role : 'assistant', content : 'hello' },
                { role : 'assistant', content : '', toolCalls : [ { id : 't1', name : 'run', arguments : {} } ] }
            ],
            pendingToolCalls : [ { id : 't1', name : 'run', arguments : {} } ],
            spendUSD         : 0.40,
            status           : 'interrupted'
        } );

        const forked = await cm.forkThread( 'src', 'dst', { resetSpend : true } );

        expect( forked.threadId ).toBe( 'dst' );
        expect( forked.status ).toBe( 'completed' );
        expect( forked.spendUSD ).toBe( 0 );
        expect( forked.messages ).toHaveLength( 2 );
        expect( ( forked.state.forkedFrom as any ).threadId ).toBe( 'src' );

        await expect( cm.forkThread( 'src', 'dst' ) ).rejects.toThrow( AIError );
        await expect( cm.forkThread( 'missing', 'x' ) ).rejects.toThrow( AIError );

        const forkedAtSeq1 = await cm.forkThread( 'src', 'dst-seq1', { atSequence : 1 } );

        expect( forkedAtSeq1.spendUSD ).toBe( 0.25 );
    } );
} );
