import { describe, it, expect } from 'vitest';
import {
    applyJsonPatch,
    diffJsonPatch,
    escapeJsonPointer,
    parseJsonPointer,
    unescapeJsonPointer
} from '../../src/core/json-patch.js';
import { InvalidInputError } from '../../src/core/error.js';

describe( 'RFC 6902 JSON Patch', () =>
{
    it( 'escapes, unescapes, and validates JSON pointers', () =>
    {
        expect( escapeJsonPointer( 'a/b~c' ) ).toBe( 'a~1b~0c' );
        expect( unescapeJsonPointer( 'a~1b~0c' ) ).toBe( 'a/b~c' );
        expect( parseJsonPointer( '' ) ).toEqual( [] );
        expect( parseJsonPointer( '/items/0/a~1b' ) ).toEqual( [ 'items', '0', 'a/b' ] );

        expect( () => parseJsonPointer( 'no-slash' ) ).toThrow( InvalidInputError );
        expect( () => parseJsonPointer( '/__proto__/polluted' ) ).toThrow( InvalidInputError );
        expect( () => parseJsonPointer( '/constructor/prototype' ) ).toThrow( InvalidInputError );
    } );

    it( 'diffs nested objects and arrays and round-trips cleanly', () =>
    {
        const before = {
            count  : 1,
            name   : 'alpha',
            nested : { ok : true, removeMe : 'bye' },
            tags   : [ 'a', 'b', 'c' ]
        };
        const after = {
            count  : 2,
            name   : 'alpha',
            nested : { ok : true, added : 42 },
            tags   : [ 'a', 'B' ],
            extra  : [ 1, 2 ]
        };

        const patch = diffJsonPatch( before, after );

        expect( patch.length ).toBeGreaterThan( 0 );
        expect( applyJsonPatch( before, patch ) ).toEqual( after );
        // Does not mutate input.
        expect( before.count ).toBe( 1 );
        expect( diffJsonPatch( before, before ) ).toEqual( [] );
    } );

    it( 'appends array items and replaces root documents', () =>
    {
        const grown = applyJsonPatch( { list : [ 1 ] }, [
            { op : 'add', path : '/list/-', value : 2 },
            { op : 'add', path : '/list/0', value : 0 }
        ] );

        expect( grown ).toEqual( { list : [ 0, 1, 2 ] } );
        expect( applyJsonPatch( { a : 1 }, [ { op : 'replace', path : '', value : { b : 2 } } ] ) ).toEqual( { b : 2 } );
        expect( diffJsonPatch( [ 1 ], [ 1, 2, 3 ] ) ).toEqual( [
            { op : 'add', path : '/-', value : 2 },
            { op : 'add', path : '/-', value : 3 }
        ] );
    } );

    it( 'supports move, copy, test, and rejects invalid operations', () =>
    {
        const doc = { a : 1, b : { c : 'hi' } };
        const result = applyJsonPatch( doc, [
            { op : 'test', path : '/a', value : 1 },
            { op : 'copy', from : '/b/c', path : '/copied' },
            { op : 'move', from : '/a', path : '/moved' },
            { op : 'remove', path : '/b/c' }
        ] );

        expect( result ).toEqual( { b : {}, copied : 'hi', moved : 1 } );
        expect( () => applyJsonPatch( doc, [ { op : 'test', path : '/a', value : 99 } ] ) ).toThrow( InvalidInputError );
        expect( () => applyJsonPatch( doc, [ { op : 'replace', path : '/missing', value : 1 } ] ) ).toThrow( InvalidInputError );
        expect( () => applyJsonPatch( doc, [ { op : 'remove', path : '/missing' } ] ) ).toThrow( InvalidInputError );
        expect( () => applyJsonPatch( doc, [ { op : 'remove', path : '' } ] ) ).toThrow( InvalidInputError );
        expect( () => applyJsonPatch( { arr : [ 1 ] }, [ { op : 'replace', path : '/arr/-', value : 2 } ] ) ).toThrow( InvalidInputError );
        expect( () => applyJsonPatch( { arr : [ 1 ] }, [ { op : 'replace', path : '/arr/5', value : 2 } ] ) ).toThrow( InvalidInputError );
        expect( () => applyJsonPatch( { arr : [ 1 ] }, [ { op : 'replace', path : '/arr/foo', value : 2 } ] ) ).toThrow( InvalidInputError );
    } );
} );
