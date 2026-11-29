/**
 * Fixed part of a Python module that writes numbers as text the way
 * JavaScript does: the FastAPI module for the headers of an answer, the
 * client for the headers of a request. A number in a header is read by
 * the other side as JavaScript wrote it.
 *
 * @module
 */

/** `_javascript_number()`, and where it starts writing an exponent. */
export const JAVASCRIPT_NUMBER = `
# Where JavaScript writes a number with an exponent: from 1e21 up, and below
# 1e-6.
_EXPONENT_FROM = 1e21
_EXPONENT_BELOW = 1e-6


def _javascript_number(number: float) -> str:
    """Write a number as JavaScript does: 2.0 is 2, 0.000015 is 0.000015."""
    if number.is_integer() and abs(number) < _EXPONENT_FROM:
        return str(int(number))
    if _EXPONENT_BELOW <= abs(number) < _EXPONENT_FROM:
        # The shortest digits, as repr has them, without an exponent.
        return str(Decimal(repr(number)))
    mantissa, exponent = repr(number).split("e")
    return f"{mantissa}e{int(exponent):+d}"
`.trim();
