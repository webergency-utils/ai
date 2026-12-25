import { describe, it, expect } from 'vitest';
import { Agent, SteeringQueue } from '../../src/agent/agent.js';
import { createTool } from '../../src/agent/tool.js';
import type { AgentEvent } from '../../src/agent/events.js';
import { schema, typedSchema, type StandardSchemaLike } from '../../src/core/schema.js';
import { InvalidInputError } from '../../src/core/error.js';
import { createMockModel } from '../../src/testing/index.js';

describe( 'Mid-run live steering & zero-boilerplate typed tools', () =>
{
    it( 'steers a running agent between turns via Agent.start() without aborting', async () =>
    {
        const seenMessages: string[][] = [];
        const model = createMockModel( {
            provider : 'openai',
            model    : 'gpt-4o',
            handler  : ( req, idx ) =>
            {
                seenMessages.push( req.messages.map( ( m ) => {return `${m.role}:${m.content}`;} ) );

                if( idx === 0 )
                {
                    return {
                        role         : 'assistant',
                        content      : 'draft 1',
                        finishReason : 'stop',
                        raw          : {}
                    };
                }

                return {
                    role         : 'assistant',
                    content      : 'revised after steer',
                    finishReason : 'stop',
                    raw          : {}
                };
            }
        } );

        const agent = new Agent( { model, maxIterations : 5 } );
        const handle = agent.start( 'write a draft' );
        const events: AgentEvent[] = [];

        for await ( const ev of handle.events )
        {
            events.push( ev );

            if( ev.type === 'text:delta' && ev.delta === 'draft 1' )
            {
                handle.steer( 'make it shorter and punchier' );
            }
        }

        const result = await handle.result;

        expect( result.text ).toBe( 'revised after steer' );
        expect( events.some( ( e ) => {return e.type === 'agent:steer';} ) ).toBe( true );
        expect( seenMessages[ 1 ]?.some( ( m ) => {return m.includes( 'make it shorter and punchier' );} ) ).toBe( true );
    } );

    it( 'drains pre-queued SteeringQueue messages before the first model call', async () =>
    {
        const steering = new SteeringQueue();

        steering.push( 'extra constraint' );
        expect( steering.size ).toBe( 1 );

        let firstSeen = '';
        const agent = new Agent( {
            model : createMockModel( {
                provider : 'openai',
                model    : 'gpt-4o',
                handler  : ( req ) =>
                {
                    firstSeen = req.messages.map( ( m ) => {return m.content;} ).join( '|' );

                    return { role : 'assistant', content : 'ok', finishReason : 'stop', raw : {} };
                }
            } )
        } );

        await agent.run( 'base task', { steering } );
        expect( firstSeen ).toContain( 'extra constraint' );
        expect( steering.size ).toBe( 0 );
    } );

    it( 'infers TArgs from typedSchema and validates Standard Schema v1 tools', async () =>
    {
        const typed = createTool( {
            name        : 'greet',
            description : 'Greet user',
            parameters  : typedSchema<{ name : string }>( schema.object( { name : schema.string() } ) ),
            execute     : async ( args ) => `Hello, ${args.name}!`
        } );

        expect( await typed.run( { name : 'Alice' } ) ).toBe( 'Hello, Alice!' );

        const std: StandardSchemaLike<unknown, { count : number }> = {
            jsonSchema  : { type : 'object', properties : { count : { type : 'number' } }, required : [ 'count' ] },
            '~standard' : {
                version  : 1,
                vendor   : 'test',
                validate : ( value ) =>
                {
                    const obj = value as { count? : unknown };

                    if( typeof obj?.count === 'number' )
                    {
                        return { value : { count : obj.count } };
                    }

                    return { issues : [ { message : 'must be number', path : [ 'count' ] } ] };
                }
            }
        };

        const stdTool = createTool( {
            name        : 'double',
            description : 'Double a number',
            parameters  : std,
            execute     : async ( args ) => args.count * 2
        } );

        expect( stdTool.toDefinition().parameters ).toEqual( std.jsonSchema );
        expect( await stdTool.run( { count : 21 } ) ).toBe( 42 );
        await expect( stdTool.run( { count : 'nope' } ) ).rejects.toThrow( InvalidInputError );
    } );
} );
