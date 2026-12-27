/** A type with its classes and intersections written out as plain objects. */
type Shape<T> = T extends readonly (infer Item)[]
  ? Shape<Item>[]
  : T extends object
    ? { [Key in keyof T]: Shape<T[Key]> }
    : T;

type Exact<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;

/**
 * Whether the class which documents a body has the same fields, of the same
 * types and as optional, as the type the service answers with.
 */
export type Matches<Dto, Type> = Exact<Shape<Dto>, Shape<Type>>;

/** Does not compile when given `false`. */
export type Assert<T extends true> = T;
