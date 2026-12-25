import { describe, it, expect } from 'vitest';
import { MessageBoard, parseMentions } from '../../src/swarm/message-board.js';
import { MemoryDocStore } from '../../src/storage/document.js';
import { CancelledError } from '../../src/core/error.js';

describe( 'MessageBoard', () =>
{
    it( 'extracts unique lowercased @mentions', () =>
    {
        expect( parseMentions( 'Hey @Alice and @bob, cc @ALICE and @all!' ) ).toEqual( [ 'alice', 'bob', 'all' ] );
        expect( parseMentions( 'no mentions here' ) ).toEqual( [] );
    } );

    it( 'posts sequential messages and supports read(since), filtering, readSeqs, headSeq, and clear', async () =>
    {
        const board = new MessageBoard( { store : new MemoryDocStore(), boardId : 'b1' } );

        expect( await board.headSeq() ).toBe( 0 );

        const m1 = await board.post( { sender : 'coord', text : '@alpha start' } );
        const m2 = await board.post( { sender : 'alpha', text : '@beta handoff', metadata : { step : 1 } } );
        const m3 = await board.post( { sender : 'beta', text : '@all done' } );

        expect( [ m1.seq, m2.seq, m3.seq ] ).toEqual( [ 1, 2, 3 ] );
        expect( await board.headSeq() ).toBe( 3 );

        const after1 = await board.read( { since : 1 } );

        expect( after1.map( ( m ) => {return m.seq;} ) ).toEqual( [ 2, 3 ] );

        const latest2 = await board.read( { limit : 2 } );

        expect( latest2.map( ( m ) => {return m.seq;} ) ).toEqual( [ 2, 3 ] );

        const byAlpha = await board.read( { sender : 'alpha' } );

        expect( byAlpha.map( ( m ) => {return m.seq;} ) ).toEqual( [ 2 ] );

        const forAlpha = await board.read( { mention : 'alpha' } );

        expect( forAlpha.map( ( m ) => {return m.seq;} ) ).toEqual( [ 1, 3 ] );

        expect( await board.read( { limit : 0 } ) ).toEqual( [] );

        const picked = await board.readSeqs( [ 3, 999, 1 ] );

        expect( picked.map( ( m ) => {return m.seq;} ) ).toEqual( [ 3, 1 ] );

        await board.clear();
        expect( await board.headSeq() ).toBe( 0 );
        expect( await board.read() ).toEqual( [] );
    } );

    it( 'wakes reactive wait(since) immediately on matching @mention or @all and ignores non-matching posts', async () =>
    {
        const board = new MessageBoard();

        const waiting = board.wait( { since : 0, recipient : 'worker-a', mentionsOnly : true, timeoutMs : 500 } );

        await board.post( { sender : 'coord', text : '@worker-b unrelated' } );

        // Post matching message after a tick.
        await new Promise<void>( ( resolve ) => {setTimeout( resolve, 10 );} );
        await board.post( { sender : 'coord', text : '@worker-a wake up' } );

        const msgs = await waiting;

        expect( msgs.map( ( m ) => {return m.seq;} ) ).toEqual( [ 1, 2 ] );

        // Race-free check-before-sleep: returns immediately when message already exists.
        const immediate = await board.wait( { since : 0, recipient : 'worker-a', mentionsOnly : true } );

        expect( immediate ).toHaveLength( 2 );
    } );

    it( 'handles wait timeout and AbortSignal cancellation cleanly', async () =>
    {
        const board = new MessageBoard();
        const timedOut = await board.wait( { since : 0, recipient : 'ghost', timeoutMs : 20 } );

        expect( timedOut ).toEqual( [] );

        const controller = new AbortController();
        const pending = board.wait( { since : 0, recipient : 'ghost', signal : controller.signal } );

        controller.abort();
        await expect( pending ).rejects.toThrow( CancelledError );

        await expect( board.wait( { since : 0, signal : controller.signal } ) ).rejects.toThrow( CancelledError );
    } );
} );
