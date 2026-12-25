import { InvalidInputError } from './error.js';

export type JsonPatchOp =
    | { op : 'add',     path : string, value : unknown }
    | { op : 'replace', path : string, value : unknown }
    | { op : 'remove',  path : string }
    | { op : 'move',    from : string, path : string }
    | { op : 'copy',    from : string, path : string }
    | { op : 'test',    path : string, value : unknown };

const FORBIDDEN_SEGMENTS = new Set( [ '__proto__', 'constructor', 'prototype' ] );

function isPlainObject( value: unknown ): value is Record<string, unknown>
{
    return value !== null && typeof value === 'object' && !Array.isArray( value );
}

function deepEqual( a: unknown, b: unknown ): boolean
{
    if( Object.is( a, b ) ){return true;}

    if( typeof a !== typeof b || a === null || b === null ){return false;}

    if( Array.isArray( a ) && Array.isArray( b ) )
    {
        if( a.length !== b.length ){return false;}

        for( let i = 0; i < a.length; i++ )
        {
            if( !deepEqual( a[ i ], b[ i ] ) ){return false;}
        }

        return true;
    }

    if( isPlainObject( a ) && isPlainObject( b ) )
    {
        const keysA = Object.keys( a );
        const keysB = Object.keys( b );

        if( keysA.length !== keysB.length ){return false;}

        for( const key of keysA )
        {
            if( !Object.prototype.hasOwnProperty.call( b, key ) || !deepEqual( a[ key ], b[ key ] ) )
            {
                return false;
            }
        }

        return true;
    }

    return false;
}

export function escapeJsonPointer( segment: string ): string
{
    return segment.replace( /~/g, '~0' ).replace( /\//g, '~1' );
}

export function unescapeJsonPointer( segment: string ): string
{
    return segment.replace( /~1/g, '/' ).replace( /~0/g, '~' );
}

export function parseJsonPointer( pointer: string ): string[]
{
    if( pointer === '' ){return [];}

    if( !pointer.startsWith( '/' ) )
    {
        throw new InvalidInputError( `Invalid JSON Pointer '${pointer}': must be empty or start with '/'` );
    }

    const segments = pointer.slice( 1 ).split( '/' ).map( unescapeJsonPointer );

    for( const segment of segments )
    {
        if( FORBIDDEN_SEGMENTS.has( segment ) )
        {
            throw new InvalidInputError( `Forbidden JSON Pointer segment '${segment}' in '${pointer}'` );
        }
    }

    return segments;
}

function joinPointer( basePath: string, segment: string | number ): string
{
    return `${basePath}/${escapeJsonPointer( String( segment ) )}`;
}

export function diffJsonPatch( prev: unknown, next: unknown, basePath: string = '' ): JsonPatchOp[]
{
    if( deepEqual( prev, next ) ){return [];}

    if( Array.isArray( prev ) && Array.isArray( next ) )
    {
        const ops: JsonPatchOp[] = [];
        const common = Math.min( prev.length, next.length );

        for( let i = 0; i < common; i++ )
        {
            ops.push( ...diffJsonPatch( prev[ i ], next[ i ], joinPointer( basePath, i ) ) );
        }

        if( next.length > prev.length )
        {
            for( let i = common; i < next.length; i++ )
            {
                ops.push( { op : 'add', path : joinPointer( basePath, '-' ), value : structuredClone( next[ i ] ) } );
            }
        }
        else if( prev.length > next.length )
        {
            // Remove from the end downward so earlier indices remain valid.
            for( let i = prev.length - 1; i >= common; i-- )
            {
                ops.push( { op : 'remove', path : joinPointer( basePath, i ) } );
            }
        }

        return ops;
    }

    if( isPlainObject( prev ) && isPlainObject( next ) )
    {
        const ops: JsonPatchOp[] = [];

        for( const key of Object.keys( prev ) )
        {
            if( !Object.prototype.hasOwnProperty.call( next, key ) )
            {
                ops.push( { op : 'remove', path : joinPointer( basePath, key ) } );
            }
            else
            {
                ops.push( ...diffJsonPatch( prev[ key ], next[ key ], joinPointer( basePath, key ) ) );
            }
        }

        for( const key of Object.keys( next ) )
        {
            if( !Object.prototype.hasOwnProperty.call( prev, key ) )
            {
                ops.push( { op : 'add', path : joinPointer( basePath, key ), value : structuredClone( next[ key ] ) } );
            }
        }

        return ops;
    }

    return [ { op : 'replace', path : basePath, value : structuredClone( next ) } ];
}

function parseArrayIndex( segment: string, length: number, allowEnd: boolean, pointer: string ): number
{
    if( segment === '-' )
    {
        if( !allowEnd )
        {
            throw new InvalidInputError( `Invalid array index '-' in JSON Pointer '${pointer}'` );
        }

        return length;
    }

    if( !/^(?:0|[1-9][0-9]*)$/.test( segment ) )
    {
        throw new InvalidInputError( `Invalid array index '${segment}' in JSON Pointer '${pointer}'` );
    }

    const index = Number( segment );
    const max = allowEnd ? length : length - 1;

    if( index < 0 || index > max )
    {
        throw new InvalidInputError( `Array index ${index} out of bounds for JSON Pointer '${pointer}'` );
    }

    return index;
}

function resolveParent( root: unknown, segments: string[], pointer: string ): { parent : unknown, key : string }
{
    let current = root;

    for( let i = 0; i < segments.length - 1; i++ )
    {
        const seg = segments[ i ]!;

        if( Array.isArray( current ) )
        {
            const idx = parseArrayIndex( seg, current.length, false, pointer );

            current = current[ idx ];
        }
        else if( isPlainObject( current ) && Object.prototype.hasOwnProperty.call( current, seg ) )
        {
            current = current[ seg ];
        }
        else
        {
            throw new InvalidInputError( `Parent path missing for JSON Pointer '${pointer}'` );
        }
    }

    return { parent : current, key : segments[ segments.length - 1 ]! };
}

function readAtPointer( root: unknown, pointer: string ): unknown
{
    const segments = parseJsonPointer( pointer );
    let current = root;

    for( const seg of segments )
    {
        if( Array.isArray( current ) )
        {
            const idx = parseArrayIndex( seg, current.length, false, pointer );

            current = current[ idx ];
        }
        else if( isPlainObject( current ) && Object.prototype.hasOwnProperty.call( current, seg ) )
        {
            current = current[ seg ];
        }
        else
        {
            throw new InvalidInputError( `Path not found for JSON Pointer '${pointer}'` );
        }
    }

    return current;
}

function setAtPointer( root: unknown, pointer: string, value: unknown, mode: 'add' | 'replace' ): unknown
{
    const segments = parseJsonPointer( pointer );

    if( segments.length === 0 )
    {
        return structuredClone( value );
    }

    const { parent, key } = resolveParent( root, segments, pointer );

    if( Array.isArray( parent ) )
    {
        const idx = parseArrayIndex( key, parent.length, mode === 'add', pointer );

        if( mode === 'add' )
        {
            parent.splice( idx, 0, structuredClone( value ) );
        }
        else
        {
            parent[ idx ] = structuredClone( value );
        }

        return root;
    }

    if( isPlainObject( parent ) )
    {
        if( mode === 'replace' && !Object.prototype.hasOwnProperty.call( parent, key ) )
        {
            throw new InvalidInputError( `Cannot replace missing property '${key}' at '${pointer}'` );
        }

        parent[ key ] = structuredClone( value );

        return root;
    }

    throw new InvalidInputError( `Cannot ${mode} at non-container path '${pointer}'` );
}

function removeAtPointer( root: unknown, pointer: string ): unknown
{
    const segments = parseJsonPointer( pointer );

    if( segments.length === 0 )
    {
        throw new InvalidInputError( 'Cannot remove root document in JSON Patch' );
    }

    const { parent, key } = resolveParent( root, segments, pointer );

    if( Array.isArray( parent ) )
    {
        const idx = parseArrayIndex( key, parent.length, false, pointer );

        parent.splice( idx, 1 );

        return root;
    }

    if( isPlainObject( parent ) )
    {
        if( !Object.prototype.hasOwnProperty.call( parent, key ) )
        {
            throw new InvalidInputError( `Cannot remove missing property '${key}' at '${pointer}'` );
        }

        delete parent[ key ];

        return root;
    }

    throw new InvalidInputError( `Cannot remove at non-container path '${pointer}'` );
}

export function applyJsonPatch<T>( doc: T, ops: readonly JsonPatchOp[] ): T
{
    let current: unknown = structuredClone( doc );

    for( const op of ops )
    {
        if( op.op === 'add' )
        {
            current = setAtPointer( current, op.path, op.value, 'add' );
        }
        else if( op.op === 'replace' )
        {
            current = setAtPointer( current, op.path, op.value, 'replace' );
        }
        else if( op.op === 'remove' )
        {
            current = removeAtPointer( current, op.path );
        }
        else if( op.op === 'copy' )
        {
            const copied = readAtPointer( current, op.from );

            current = setAtPointer( current, op.path, copied, 'add' );
        }
        else if( op.op === 'move' )
        {
            const moved = readAtPointer( current, op.from );

            current = removeAtPointer( current, op.from );
            current = setAtPointer( current, op.path, moved, 'add' );
        }
        else if( op.op === 'test' )
        {
            const actual = readAtPointer( current, op.path );

            if( !deepEqual( actual, op.value ) )
            {
                throw new InvalidInputError( `JSON Patch test failed at '${op.path}'` );
            }
        }
    }

    return current as T;
}
