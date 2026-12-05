/**
 * The fixed part of a generated Rust module.
 *
 * `serde` checks the shape of a value and stops at the first thing that
 * is wrong. A contract says more (lengths, bounds, patterns, closed
 * objects), and its TypeScript side reports every issue with its path. So
 * the generated module does not rely on `serde` to validate: it carries
 * the contract's schemas as static data and this small interpreter for
 * them. A request is checked as plain JSON first, with every issue
 * collected, and only then turned into the typed value a handler
 * receives. What a handler returns goes the other way: to JSON, checked,
 * then sent.
 *
 * The interpreter covers the JSON Schema that Zod emits, not all of JSON
 * Schema, and it words and codes its issues the way Zod does.
 *
 * The text is Rust as rustfmt writes it: `./scripts/test-rust` runs
 * `cargo fmt --check` over the module it becomes part of. It is inside a
 * `String.raw` template, so it holds no backtick and no `${`. A sample in
 * a doc comment is in a `~~~text` fence: rustdoc compiles and runs an
 * indented block as a test of the crate the module is in.
 *
 * @module
 */

/** `MaybeAbsent<T>`: a public type of the module, written when it is used. */
export const MAYBE_ABSENT = String.raw`
/// A member that may be left out, be null, or have a value: three
/// different things on the wire.
///
/// A field of this type needs two serde attributes, which the generated
/// structs have. The first makes a member that is left out absent; the
/// second keeps an absent member from being written. Without them an
/// absent member reads and writes as null.
///
/// ~~~text
/// #[serde(default, skip_serializing_if = "MaybeAbsent::is_absent")]
/// pub note: MaybeAbsent<String>,
/// ~~~
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default)]
pub enum MaybeAbsent<T> {
    /// The member is not there.
    #[default]
    Absent,
    /// The member is there and is null.
    Null,
    /// The member has a value.
    Value(T),
}

impl<T> MaybeAbsent<T> {
    /// Whether the member is not there.
    #[must_use]
    pub const fn is_absent(&self) -> bool {
        matches!(self, Self::Absent)
    }

    /// Whether the member is there and is null.
    #[must_use]
    pub const fn is_null(&self) -> bool {
        matches!(self, Self::Null)
    }

    /// The value, if the member has one.
    #[must_use]
    pub const fn value(&self) -> Option<&T> {
        match self {
            Self::Value(value) => Some(value),
            Self::Absent | Self::Null => None,
        }
    }

    /// The same state, with a reference to the value.
    #[must_use]
    pub const fn as_ref(&self) -> MaybeAbsent<&T> {
        match self {
            Self::Absent => MaybeAbsent::Absent,
            Self::Null => MaybeAbsent::Null,
            Self::Value(value) => MaybeAbsent::Value(value),
        }
    }

    /// The same state, with the value changed.
    pub fn map<U>(self, change: impl FnOnce(T) -> U) -> MaybeAbsent<U> {
        match self {
            Self::Absent => MaybeAbsent::Absent,
            Self::Null => MaybeAbsent::Null,
            Self::Value(value) => MaybeAbsent::Value(change(value)),
        }
    }

    /// None for a member that is not there; else its value, or None for
    /// null.
    #[must_use]
    pub fn into_option(self) -> Option<Option<T>> {
        match self {
            Self::Absent => None,
            Self::Null => Some(None),
            Self::Value(value) => Some(Some(value)),
        }
    }
}

impl<T> From<T> for MaybeAbsent<T> {
    fn from(value: T) -> Self {
        Self::Value(value)
    }
}

impl<T> From<Option<T>> for MaybeAbsent<T> {
    /// A member that is there: its value, or null.
    fn from(value: Option<T>) -> Self {
        value.map_or(Self::Null, Self::Value)
    }
}

impl<T> From<Option<Option<T>>> for MaybeAbsent<T> {
    /// None is a member that is not there.
    fn from(value: Option<Option<T>>) -> Self {
        value.map_or(Self::Absent, Self::from)
    }
}

impl<T: Serialize> Serialize for MaybeAbsent<T> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        // An absent member is not written at all: its field is skipped.
        self.value().serialize(serializer)
    }
}

impl<'de, T: Deserialize<'de>> Deserialize<'de> for MaybeAbsent<T> {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        // Called for a member that is there.
        Option::<T>::deserialize(deserializer).map(Self::from)
    }
}
`.trim();

/** `InternalError`: what a handler fails with outside the contract. */
export const INTERNAL_ERROR = String.raw`
/// A failure that is not part of the contract: answered as a 500 that
/// says nothing about the cause, and reported through the tracing crate
/// with the operation it happened in.
///
/// Any error converts into it, and so does a message, so the question
/// mark works in a handler on whatever it calls. It is not an error type
/// itself: one that were could not be made from every error.
#[derive(Debug)]
pub struct InternalError(Box<dyn std::error::Error + Send + Sync>);

impl InternalError {
    /// The error it was made from.
    #[must_use]
    pub fn into_inner(self) -> Box<dyn std::error::Error + Send + Sync> {
        self.0
    }
}

impl<E: Into<Box<dyn std::error::Error + Send + Sync>>> From<E> for InternalError {
    fn from(error: E) -> Self {
        Self(error.into())
    }
}

impl fmt::Display for InternalError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(f)
    }
}
`.trim();

/** The private module that checks requests and responses. */
export const RUNTIME = String.raw`
/// Checks requests and responses against the contract. The module's API is
/// its types, the Handlers trait and the router; nothing in here is part
/// of it.
#[allow(
    dead_code,
    reason = "one runtime for every contract: this one may not use each keyword or request part"
)]
mod runtime {
    use std::collections::HashMap;
    use std::fmt::Write as _;
    use std::sync::OnceLock;

    use axum::body::Bytes;
    use axum::extract::rejection::{BytesRejection, PathRejection};
    use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode};
    use axum::middleware::Next;
    use axum::response::{IntoResponse, Response};
    use serde::de::DeserializeOwned;
    use serde::{Deserialize, Serialize};
    use serde_json::{Map, Number, Value};

    // -------------------------------------------------------------------------
    // Schemas
    // -------------------------------------------------------------------------

    /// A JSON type a schema allows.
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub(super) enum Type {
        Null,
        Boolean,
        Integer,
        Number,
        String,
        Array,
        Object,
    }

    impl Type {
        /// The name Zod has for it in a message.
        fn name(self) -> &'static str {
            match self {
                Type::Null => "null",
                Type::Boolean => "boolean",
                Type::Integer | Type::Number => "number",
                Type::String => "string",
                Type::Array => "array",
                Type::Object => "object",
            }
        }
    }

    /// A value a schema names: its constant, or one of its options.
    #[derive(Debug, Clone, Copy, PartialEq)]
    pub(super) enum Literal {
        Null,
        Bool(bool),
        Number(f64),
        Text(&'static str),
    }

    impl Literal {
        fn is(self, value: &Value) -> bool {
            match self {
                Literal::Null => value.is_null(),
                Literal::Bool(expected) => value.as_bool() == Some(expected),
                Literal::Number(expected) => value.as_f64() == Some(expected),
                Literal::Text(expected) => value.as_str() == Some(expected),
            }
        }

        /// The literal as JSON writes it.
        fn json(self) -> String {
            match self {
                Literal::Null => "null".into(),
                Literal::Bool(value) => value.to_string(),
                Literal::Number(value) => js_number(value),
                Literal::Text(value) => Value::from(value).to_string(),
            }
        }
    }

    /// What happens to the members of an object that its schema does not
    /// name.
    #[derive(Debug, Clone, Copy)]
    pub(super) enum Additional {
        Ignored,
        Refused,
        Each(&'static Schema),
    }

    /// What the contract says a JSON value has to be: the keywords of JSON
    /// Schema that a contract uses. A keyword that is not set does not
    /// constrain the value.
    #[derive(Debug, Clone, Copy)]
    pub(super) struct Schema {
        /// The schema this one stands for.
        pub(super) reference: Option<&'static Schema>,
        /// The types the value may have; none listed means any.
        pub(super) types: &'static [Type],
        pub(super) constant: Option<Literal>,
        pub(super) options: Option<&'static [Literal]>,
        pub(super) any_of: Option<&'static [Schema]>,
        /// The member that decides which alternative a value is: each
        /// alternative is an object that requires it, with a text
        /// constant of its own.
        pub(super) tag: Option<&'static str>,
        pub(super) all_of: Option<&'static [Schema]>,
        /// What the value has to satisfy besides its type, in the order
        /// Zod checks it.
        pub(super) checks: &'static [Check],
        /// The schema of every item of a list.
        pub(super) items: Option<&'static Schema>,
        /// The schemas of a tuple's items, by position.
        pub(super) prefix_items: Option<&'static [Schema]>,
        /// The members of an object, in the order the contract has them.
        pub(super) properties: Option<&'static [(&'static str, Schema)]>,
        pub(super) required: &'static [&'static str],
        pub(super) additional: Additional,
    }

    impl Schema {
        /// The schema that accepts every value.
        pub(super) const ANY: Schema = Schema {
            reference: None,
            types: &[],
            constant: None,
            options: None,
            any_of: None,
            tag: None,
            all_of: None,
            checks: &[],
            items: None,
            prefix_items: None,
            properties: None,
            required: &[],
            additional: Additional::Ignored,
        };

        /// Whether it is of a list, which Zod caps (not of a tuple).
        fn is_list(&self) -> bool {
            matches!(self.types, [Type::Array]) && self.prefix_items.is_none()
        }

        /// The schema itself, or the one it stands for.
        fn resolved(&'static self) -> &'static Schema {
            let mut schema = self;
            while let Some(target) = schema.reference {
                schema = target;
            }
            schema
        }

        fn allows(&self, wanted: Type) -> bool {
            self.types.contains(&wanted)
        }

        fn property(&self, name: &str) -> Option<&'static Schema> {
            let (_, schema) = self.properties?.iter().find(|(known, _)| *known == name)?;
            Some(schema)
        }

        /// The type the schema asks for, as Zod words it in a message.
        fn expected(&self) -> &'static str {
            // With null: the other type.
            match self.types.iter().find(|allowed| **allowed != Type::Null) {
                Some(Type::Array) if self.prefix_items.is_some() => "tuple",
                Some(Type::Object) if self.properties.is_none() => "record",
                Some(allowed) => allowed.name(),
                // No type: anything, which a missing value is not.
                None => "nonoptional",
            }
        }
    }

    /// The words of an issue about a length, by what the value is: Zod
    /// counts the characters of a string and the items of a list.
    #[derive(Debug, Clone, Copy)]
    pub(super) struct LengthWords {
        pub(super) string: &'static str,
        pub(super) array: &'static str,
    }

    /// The words of the issues only an integer format raises.
    #[derive(Debug, Clone, Copy)]
    pub(super) struct IntegerWords {
        /// A number with a fraction: an issue that stops the checks after it.
        pub(super) not_integer: &'static str,
        /// A number below the least integer a JavaScript number holds
        /// exactly.
        pub(super) unsafe_small: &'static str,
        /// A number above the greatest one.
        pub(super) unsafe_big: &'static str,
    }

    /// What a check asks of a value, with the words of each issue it
    /// raises, as the contract has them.
    #[derive(Debug, Clone, Copy)]
    pub(super) enum Rule {
        MinLength {
            minimum: usize,
            message: LengthWords,
        },
        MaxLength {
            maximum: usize,
            message: LengthWords,
        },
        LengthEquals {
            length: usize,
            too_small: LengthWords,
            too_big: LengthWords,
        },
        GreaterThan {
            value: f64,
            inclusive: bool,
            message: &'static str,
        },
        LessThan {
            value: f64,
            inclusive: bool,
            message: &'static str,
        },
        MultipleOf {
            value: f64,
            message: &'static str,
        },
        /// A number of a format: an integer one or not, within
        /// the format's bounds.
        NumberFormat {
            minimum: f64,
            maximum: f64,
            integer: Option<IntegerWords>,
            too_small: &'static str,
            too_big: &'static str,
        },
        Pattern {
            pattern: &'static Pattern,
            message: &'static str,
        },
        StartsWith {
            prefix: &'static str,
            message: &'static str,
        },
        EndsWith {
            suffix: &'static str,
            message: &'static str,
        },
        Includes {
            infix: &'static str,
            message: &'static str,
        },
    }

    /// A check of the contract, in the order Zod runs the checks of a
    /// schema.
    #[derive(Debug, Clone, Copy)]
    pub(super) struct Check {
        rule: Rule,
        /// Whether its issue stops the checks after it.
        abort: bool,
    }

    impl Check {
        pub(super) const fn new(rule: Rule) -> Self {
            Self { rule, abort: false }
        }

        /// A check whose issue stops the checks after it.
        pub(super) const fn aborting(rule: Rule) -> Self {
            Self { rule, abort: true }
        }

        /// Whether it checks a length: of a string or a list, whatever
        /// type the schema asks for.
        fn is_length(&self) -> bool {
            matches!(
                self.rule,
                Rule::MinLength { .. } | Rule::MaxLength { .. } | Rule::LengthEquals { .. }
            )
        }
    }

    /// Whether a number is a multiple of a step, as Zod decides: the
    /// quotient is within four units in the last place of the nearest
    /// integer. (Which of two is nearest to a half changes nothing: both
    /// are a half away.)
    fn is_multiple(amount: f64, step: f64) -> bool {
        let ratio = amount / step;
        if !ratio.is_finite() {
            return false;
        }
        (ratio - ratio.round()).abs() < 4.0 * f64::EPSILON * ratio.abs().max(1.0)
    }

    /// The issue a check of one value raises for it, if it raises one:
    /// none for a value of another type.
    fn failure(rule: Rule, value: &Value) -> Option<(Code, &'static str)> {
        let (fails, code, message) = match (rule, value) {
            (
                Rule::GreaterThan {
                    value: bound,
                    inclusive,
                    message,
                },
                Value::Number(number),
            ) => {
                let amount = number.as_f64().unwrap_or(f64::NAN);
                let above = if inclusive {
                    amount >= bound
                } else {
                    amount > bound
                };
                (!above, Code::TooSmall, message)
            }
            (
                Rule::LessThan {
                    value: bound,
                    inclusive,
                    message,
                },
                Value::Number(number),
            ) => {
                let amount = number.as_f64().unwrap_or(f64::NAN);
                let below = if inclusive {
                    amount <= bound
                } else {
                    amount < bound
                };
                (!below, Code::TooBig, message)
            }
            (
                Rule::MultipleOf {
                    value: step,
                    message,
                },
                Value::Number(number),
            ) => {
                let amount = number.as_f64().unwrap_or(f64::NAN);
                (!is_multiple(amount, step), Code::NotMultipleOf, message)
            }
            (Rule::Pattern { pattern, message }, Value::String(text)) => {
                (!pattern.matches(text), Code::InvalidFormat, message)
            }
            (Rule::StartsWith { prefix, message }, Value::String(text)) => {
                (!text.starts_with(prefix), Code::InvalidFormat, message)
            }
            (Rule::EndsWith { suffix, message }, Value::String(text)) => {
                (!text.ends_with(suffix), Code::InvalidFormat, message)
            }
            (Rule::Includes { infix, message }, Value::String(text)) => {
                (!text.contains(infix), Code::InvalidFormat, message)
            }
            _ => return None,
        };
        fails.then_some((code, message))
    }

    // -------------------------------------------------------------------------
    // Checking
    // -------------------------------------------------------------------------

    /// One thing a value got wrong.
    #[derive(Debug, Clone, PartialEq, Serialize)]
    struct Issue {
        /// Where: keys and indexes from the root of the part that was checked.
        path: Vec<Value>,
        /// What is wrong there.
        message: String,
        code: Code,
    }

    /// The kind of an issue, named as Zod names it.
    #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
    #[serde(rename_all = "snake_case")]
    enum Code {
        InvalidType,
        InvalidValue,
        InvalidUnion,
        InvalidFormat,
        TooSmall,
        TooBig,
        NotMultipleOf,
        UnrecognizedKeys,
    }

    /// The part of a request a schema describes.
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    enum Part {
        Body,
        Query,
        Params,
        Headers,
    }

    impl Part {
        fn name(self) -> &'static str {
            match self {
                Part::Body => "body",
                Part::Query => "query",
                Part::Params => "params",
                Part::Headers => "headers",
            }
        }

        fn prefix(self) -> &'static str {
            match self {
                Part::Body => "Validation error",
                Part::Query => "Query validation error",
                Part::Params => "Params validation error",
                Part::Headers => "Header validation error",
            }
        }

        /// Whether the values of the part arrive as text.
        fn is_text(self) -> bool {
            matches!(self, Part::Query | Part::Params | Part::Headers)
        }
    }

    /// The type of a JSON value. A number is a number: whether it is an
    /// integer is a question about its value.
    fn type_of(value: &Value) -> Type {
        match value {
            Value::Null => Type::Null,
            Value::Bool(_) => Type::Boolean,
            Value::Number(_) => Type::Number,
            Value::String(_) => Type::String,
            Value::Array(_) => Type::Array,
            Value::Object(_) => Type::Object,
        }
    }

    /// The largest integer a JavaScript number holds exactly.
    const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

    /// The integer a number is, if it is one that every side can hold.
    fn whole(number: f64) -> Option<i64> {
        let safe = number.fract() == 0.0 && number.abs() <= MAX_SAFE_INTEGER;
        #[allow(
            clippy::cast_possible_truncation,
            reason = "checked above: the cast neither truncates nor wraps"
        )]
        safe.then_some(number as i64)
    }

    /// Reads a value's numbers as JavaScript does, which has one kind of
    /// number: 2.0 is the integer 2. Done once, before a value is checked,
    /// so that checking only reads and the typed value is built from what
    /// was checked. It holds everywhere in the value, also where the
    /// contract says nothing about a member: the TypeScript handlers see
    /// 2 there too.
    fn as_javascript(value: &mut Value) {
        match value {
            Value::Number(number) if number.is_f64() => {
                if let Some(integer) = number.as_f64().and_then(whole) {
                    *number = Number::from(integer);
                }
            }
            Value::Array(items) => items.iter_mut().for_each(as_javascript),
            Value::Object(members) => members.values_mut().for_each(as_javascript),
            _ => {}
        }
    }

    /// A number as JavaScript writes it: an integer has no fraction.
    fn js_number(number: f64) -> String {
        if let Some(integer) = whole(number) {
            return integer.to_string();
        }
        let magnitude = number.abs();
        if !(1e-6..1e21).contains(&magnitude) {
            // JavaScript writes an exponent there, with its sign: 1e-7, 1e+21.
            let text = format!("{number:e}");
            return match text.split_once('e') {
                Some((mantissa, exponent)) if !exponent.starts_with('-') => {
                    format!("{mantissa}e+{exponent}")
                }
                _ => text,
            };
        }
        number.to_string()
    }

    /// A JavaScript pattern as one this engine reads the same way, with
    /// the flags JavaScript read it with: m and s. (Under i, the generator
    /// spells the pattern out without it.)
    ///
    /// In JavaScript, without the u flag, the classes for digits and word
    /// characters and the word boundary are ASCII; here they are Unicode
    /// unless written out. With the m flag, ^ and $ are also either side
    /// of a line terminator, which is one of four characters there and a
    /// line feed here.
    fn from_javascript(pattern: &str, flags: &str) -> String {
        let mut out = String::with_capacity(pattern.len() + 16);
        if flags.contains('s') {
            out.push_str("(?s)");
        }
        let lines = flags.contains('m');
        let mut in_class = false;
        let mut chars = pattern.chars();
        while let Some(c) = chars.next() {
            match c {
                '\\' => match (chars.next(), in_class) {
                    (Some('d'), false) => out.push_str("[0-9]"),
                    (Some('w'), false) => out.push_str("[A-Za-z0-9_]"),
                    (Some('b'), false) => out.push_str("(?-u:\\b)"),
                    (Some('B'), false) => out.push_str("(?-u:\\B)"),
                    (Some('d'), true) => out.push_str("0-9"),
                    (Some('w'), true) => out.push_str("A-Za-z0-9_"),
                    // Also inside a class, where a class is a union.
                    (Some('D'), _) => out.push_str("[^0-9]"),
                    (Some('W'), _) => out.push_str("[^A-Za-z0-9_]"),
                    // In a class, a backspace.
                    (Some('b'), true) => out.push_str("\\x08"),
                    (Some(other), _) => {
                        out.push('\\');
                        out.push(other);
                    }
                    (None, _) => out.push('\\'),
                },
                '[' if !in_class => {
                    in_class = true;
                    out.push(c);
                }
                ']' if in_class => {
                    in_class = false;
                    out.push(c);
                }
                '^' if lines && !in_class => out.push_str("(?:(?<=[\n\r\u{2028}\u{2029}])|\\A)"),
                '$' if lines && !in_class => out.push_str("(?=[\n\r\u{2028}\u{2029}]|\\z)"),
                _ => out.push(c),
            }
        }
        out
    }

    /// A pattern of the contract: a regular expression as JavaScript reads
    /// it, compiled once.
    #[derive(Debug)]
    pub(super) struct Pattern {
        source: &'static str,
        flags: &'static str,
        compiled: OnceLock<Result<fancy_regex::Regex, String>>,
    }

    impl Pattern {
        pub(super) const fn new(source: &'static str) -> Self {
            Self::with_flags(source, "")
        }

        /// A pattern JavaScript reads with flags: m, s.
        pub(super) const fn with_flags(source: &'static str, flags: &'static str) -> Self {
            Self {
                source,
                flags,
                compiled: OnceLock::new(),
            }
        }

        /// The compiled pattern, or why it does not compile here.
        fn regex(&self) -> Result<&fancy_regex::Regex, &str> {
            let compiled = self.compiled.get_or_init(|| {
                fancy_regex::Regex::new(&from_javascript(self.source, self.flags))
                    .map_err(|error| error.to_string())
            });
            compiled.as_ref().map_err(String::as_str)
        }

        /// Whether the text matches. Text the engine gives up on (it
        /// bounds how far it backtracks) does not match, and is reported.
        fn matches(&self, text: &str) -> bool {
            let Ok(regex) = self.regex() else {
                return false;
            };
            regex.is_match(text).unwrap_or_else(|error| {
                let pattern = self.source;
                tracing::warn!(pattern, %error, "a pattern could not be matched");
                false
            })
        }
    }

    /// Compiles every pattern of the contract, so that one this engine
    /// cannot read is found when the server starts and not by a request,
    /// which it would refuse whatever its value.
    ///
    /// Panics with the pattern if one does not compile.
    pub(super) fn compile(patterns: &[&Pattern]) {
        for pattern in patterns {
            if let Err(error) = pattern.regex() {
                let source = pattern.source;
                panic!("the pattern {source:?} of the contract does not compile: {error}");
            }
        }
    }

    /// A step from a value to one of its parts.
    #[derive(Debug, Clone, Copy)]
    enum Step<'a> {
        Member(&'a str),
        Item(usize),
    }

    /// What is wrong with a value: nothing, if it fits. The last argument
    /// says whether the value arrived as text (a query, a path, headers).
    fn issues_of(schema: &'static Schema, value: Option<&Value>, text: bool) -> Vec<Issue> {
        let mut checker = Checker {
            issues: Vec::new(),
            path: Vec::new(),
            text,
            stops: 0,
        };
        checker.check(schema, value);
        checker.issues
    }

    /// What is wrong with a value a handler produced, as text for the log;
    /// nothing if it fits its schema.
    pub(super) fn rejected(schema: &'static Schema, value: &Value) -> Option<String> {
        let issues = issues_of(schema, Some(value), false);
        (!issues.is_empty()).then(|| serde_json::to_string(&issues).unwrap_or_default())
    }

    /// Checks JSON values against a schema and collects what is wrong.
    struct Checker<'a> {
        issues: Vec<Issue>,
        /// Where the value being checked is. It borrows the names: a path
        /// is written out for an issue, and for nothing else.
        path: Vec<Step<'a>>,
        /// Whether the values arrived as text (a query, a path, headers).
        text: bool,
        /// How many issues stop the checks after them: what Zod raises
        /// with continue false.
        stops: usize,
    }

    impl<'a> Checker<'a> {
        fn issue(&mut self, code: Code, message: impl Into<String>) {
            self.raise(code, message, false);
        }

        /// Records an issue, which stops the checks after it if it says so.
        fn raise(&mut self, code: Code, message: impl Into<String>, stops: bool) {
            self.stops += usize::from(stops);
            let path = self
                .path
                .iter()
                .map(|step| match *step {
                    Step::Member(name) => Value::from(name),
                    Step::Item(index) => Value::from(index),
                })
                .collect();
            self.issues.push(Issue {
                path,
                message: message.into(),
                code,
            });
        }

        /// Checks the value at a member or an index.
        fn check_at(&mut self, step: Step<'a>, schema: &'static Schema, value: Option<&'a Value>) {
            self.path.push(step);
            self.check(schema, value);
            self.path.pop();
        }

        /// Checks a value and records what is wrong. The value is only
        /// read, so that trying an alternative costs no copy.
        fn check(&mut self, schema: &'static Schema, value: Option<&'a Value>) {
            let schema = schema.resolved();

            // A value that is listed: a missing one is not.
            if let Some(constant) = schema.constant {
                if !value.is_some_and(|value| constant.is(value)) {
                    let expected = constant.json();
                    self.issue(
                        Code::InvalidValue,
                        format!("Invalid input: expected {expected}"),
                    );
                }
                return;
            }
            if let Some(options) = schema.options {
                if !value.is_some_and(|value| options.iter().any(|option| option.is(value))) {
                    let listed: Vec<String> = options.iter().map(|option| option.json()).collect();
                    let listed = listed.join("|");
                    self.issue(
                        Code::InvalidValue,
                        format!("Invalid option: expected one of {listed}"),
                    );
                }
                return;
            }
            if let Some(alternatives) = schema.any_of {
                self.check_alternatives(schema, alternatives, value);
                return;
            }

            // Null beside one other type is that type, nullable; beside
            // several it is a union.
            let several = schema
                .types
                .iter()
                .filter(|allowed| **allowed != Type::Null)
                .count()
                > 1;
            let Some(value) = value else {
                if several {
                    self.issue(Code::InvalidUnion, "Invalid input");
                } else {
                    let expected = schema.expected();
                    self.issue(
                        Code::InvalidType,
                        format!("Invalid input: expected {expected}, received undefined"),
                    );
                }
                return;
            };
            // Issues that stop the checks after them, raised before this
            // value.
            let before = self.stops;
            if schema.is_list() && self.over_length(schema.checks, value) {
                return;
            }
            let typed = self.has_type(schema, value, several);
            if typed {
                match value {
                    Value::Array(items) => self.check_items(schema, items),
                    Value::Object(members) => self.check_object(schema, members),
                    _ => {}
                }
                if let Some(parts) = schema.all_of {
                    for part in parts {
                        self.check(part, Some(value));
                    }
                }
            }
            for check in schema.checks {
                let stopped = self.stops > before;
                // A length is checked on a string or a list of any schema.
                if check.is_length() {
                    if !stopped {
                        self.check_length(check, value);
                    }
                } else if typed && !stopped {
                    self.run(check, value);
                }
            }
        }

        /// Whether a list is longer than its leading bounds allow. Such a
        /// list gets the issue of the first bound it is over, and its items
        /// are not looked at.
        fn over_length(&mut self, checks: &[Check], value: &Value) -> bool {
            let Value::Array(items) = value else {
                return false;
            };
            let count = items.len();
            let bounds = checks
                .iter()
                .map_while(|check| match check.rule {
                    Rule::MinLength { .. } => Some(None),
                    Rule::MaxLength { maximum, message } => Some(Some((maximum, message))),
                    Rule::LengthEquals {
                        length, too_big, ..
                    } => Some(Some((length, too_big))),
                    _ => None,
                })
                .flatten();
            let over = bounds.clone().map(|(bound, _)| bound).min();
            if over.is_none_or(|least| count <= least) {
                return false;
            }
            if let Some((_, words)) = bounds.into_iter().find(|(bound, _)| count > *bound) {
                self.raise(Code::TooBig, words.array, true);
            }
            true
        }

        fn check_length(&mut self, check: &Check, value: &Value) {
            // A string in code points, as Zod counts it.
            let (length, string) = match value {
                Value::String(text) => (text.chars().count(), true),
                Value::Array(items) => (items.len(), false),
                _ => return,
            };
            let words = |words: LengthWords| if string { words.string } else { words.array };
            match check.rule {
                Rule::MinLength { minimum, message } if length < minimum => {
                    self.raise(Code::TooSmall, words(message), check.abort);
                }
                Rule::MaxLength { maximum, message } if length > maximum => {
                    self.raise(Code::TooBig, words(message), check.abort);
                }
                Rule::LengthEquals {
                    length: wanted,
                    too_small,
                    ..
                } if length < wanted => {
                    self.raise(Code::TooSmall, words(too_small), check.abort);
                }
                Rule::LengthEquals {
                    length: wanted,
                    too_big,
                    ..
                } if length > wanted => {
                    self.raise(Code::TooBig, words(too_big), check.abort);
                }
                _ => {}
            }
        }

        /// Runs a check that is not of a length, on a value of the
        /// schema's type.
        fn run(&mut self, check: &Check, value: &Value) {
            let stops = check.abort;
            let (
                Rule::NumberFormat {
                    minimum,
                    maximum,
                    integer,
                    too_small,
                    too_big,
                },
                Value::Number(number),
            ) = (check.rule, value)
            else {
                if let Some((code, message)) = failure(check.rule, value) {
                    self.raise(code, message, stops);
                }
                return;
            };
            let amount = number.as_f64().unwrap_or(f64::NAN);
            // An integer format refuses a fraction, then a number a
            // JavaScript number does not hold exactly.
            if let Some(words) = integer {
                if amount.fract() != 0.0 {
                    self.raise(Code::InvalidType, words.not_integer, true);
                    return;
                }
                if amount > MAX_SAFE_INTEGER {
                    self.raise(Code::TooBig, words.unsafe_big, stops);
                    return;
                }
                if amount < -MAX_SAFE_INTEGER {
                    self.raise(Code::TooSmall, words.unsafe_small, stops);
                    return;
                }
            }
            if amount < minimum {
                self.raise(Code::TooSmall, too_small, stops);
            }
            if amount > maximum {
                self.raise(Code::TooBig, too_big, stops);
            }
        }

        /// Whether the value has a type the schema allows; records the
        /// issue if not.
        fn has_type(&mut self, schema: &Schema, value: &Value, several: bool) -> bool {
            if schema.types.is_empty() {
                return true;
            }
            let actual = type_of(value);
            let integral = value.as_f64().is_some_and(|number| number.fract() == 0.0);
            let fits = schema.types.iter().any(|allowed| match allowed {
                Type::Integer => actual == Type::Number && integral,
                other => *other == actual,
            });
            if fits {
                return true;
            }
            if several {
                self.issue(Code::InvalidUnion, "Invalid input");
                return false;
            }
            let expected = schema.expected();
            let numeric = schema.allows(Type::Integer) || schema.allows(Type::Number);
            if schema.allows(Type::Integer) && actual == Type::Number {
                // The right kind and the wrong value: the number's format
                // says what is wrong with it.
                return true;
            }
            let received = if let (true, true, Some(text)) = (self.text, numeric, value.as_str()) {
                // Text that is not a number, read as a number: none at
                // all, or one too large to be one.
                infinity(text).unwrap_or("NaN")
            } else {
                actual.name()
            };
            self.issue(
                Code::InvalidType,
                format!("Invalid input: expected {expected}, received {received}"),
            );
            false
        }

        fn check_alternatives(
            &mut self,
            schema: &'static Schema,
            alternatives: &'static [Schema],
            value: Option<&'a Value>,
        ) {
            // T or null: what is wrong with a value that is not null is
            // what is wrong with it as a T.
            let mut others = alternatives
                .iter()
                .filter(|alternative| alternative.resolved().types != [Type::Null]);
            if let (Some(only), None, true) = (others.next(), others.next(), alternatives.len() > 1)
            {
                if !value.as_ref().is_some_and(|value| value.is_null()) {
                    self.check(only, value);
                }
                return;
            }

            // A member that tells the alternatives apart decides which
            // one the value is checked as. The contract names it.
            let Some(value) = value else {
                if schema.tag.is_some() {
                    self.issue(
                        Code::InvalidType,
                        "Invalid input: expected object, received undefined",
                    );
                } else {
                    self.issue(Code::InvalidUnion, "Invalid input");
                }
                return;
            };
            if let Some(tag) = schema.tag {
                if !value.is_object() {
                    let actual = type_of(value).name();
                    self.issue(
                        Code::InvalidType,
                        format!("Invalid input: expected object, received {actual}"),
                    );
                    return;
                }
                let constant = |alternative: &'static Schema| match alternative
                    .resolved()
                    .property(tag)?
                    .constant?
                {
                    Literal::Text(constant) => Some(constant),
                    _ => None,
                };
                let given = value.get(tag).and_then(Value::as_str);
                let chosen = alternatives
                    .iter()
                    .find(|alternative| given.is_some() && constant(alternative) == given);
                if let Some(alternative) = chosen {
                    self.check(alternative, Some(value));
                } else {
                    let listed: Vec<String> = alternatives
                        .iter()
                        .filter_map(constant)
                        .map(|constant| format!("'{constant}'"))
                        .collect();
                    let listed = listed.join(" | ");
                    self.path.push(Step::Member(tag));
                    self.issue(
                        Code::InvalidUnion,
                        format!("Invalid discriminator value. Expected {listed}"),
                    );
                    self.path.pop();
                }
                return;
            }

            // Each alternative is tried once. One that fits has nothing to
            // report, so it is not checked a second time: in a union that
            // refers to itself that would double the work at every level.
            let text = self.text;
            if !alternatives
                .iter()
                .any(|alternative| issues_of(alternative, Some(value), text).is_empty())
            {
                self.issue(Code::InvalidUnion, "Invalid input");
            }
        }

        fn check_items(&mut self, schema: &Schema, items: &'a [Value]) {
            // A tuple gives a schema per position; a list one for every item.
            for (index, item) in items.iter().enumerate() {
                let positioned = schema.prefix_items.and_then(|schemas| schemas.get(index));
                if let Some(schema) = positioned.or(schema.items) {
                    self.check_at(Step::Item(index), schema, Some(item));
                }
            }
        }

        fn check_object(&mut self, schema: &Schema, members: &'a Map<String, Value>) {
            for (name, property) in schema.properties.into_iter().flatten() {
                match members.get(*name) {
                    Some(member) => self.check_at(Step::Member(name), property, Some(member)),
                    None if schema.required.contains(name) => {
                        self.check_at(Step::Member(name), property, None);
                    }
                    None => {}
                }
            }

            // Members the schema does not name: refused by a closed
            // object, checked by a mapping, ignored otherwise.
            match schema.additional {
                Additional::Ignored => {}
                Additional::Refused => {
                    let unknown: Vec<String> = members
                        .keys()
                        .filter(|name| schema.property(name).is_none())
                        .map(|name| format!("\"{name}\""))
                        .collect();
                    if !unknown.is_empty() {
                        let noun = if unknown.len() == 1 { "key" } else { "keys" };
                        let unknown = unknown.join(", ");
                        self.issue(
                            Code::UnrecognizedKeys,
                            format!("Unrecognized {noun}: {unknown}"),
                        );
                    }
                }
                Additional::Each(each) => {
                    for (name, member) in members {
                        if schema.property(name).is_none() {
                            self.check_at(Step::Member(name), each, Some(member));
                        }
                    }
                }
            }
        }
    }

    // -------------------------------------------------------------------------
    // Requests and responses
    // -------------------------------------------------------------------------

    /// The number a text is, as JavaScript reads it when it converts text
    /// to a number: blank text is 0, and 0x, 0o and 0b start a hexadecimal,
    /// octal or binary integer.
    fn number_from_text(text: &str) -> Option<Number> {
        let text = text.trim();
        if text.is_empty() {
            return Some(Number::from(0));
        }
        let radix = match text.get(..2) {
            Some("0x" | "0X") => Some(16),
            Some("0o" | "0O") => Some(8),
            Some("0b" | "0B") => Some(2),
            _ => None,
        };
        if let Some(radix) = radix {
            return u64::from_str_radix(&text[2..], radix)
                .ok()
                .map(Number::from);
        }
        let number = decimal(text)?;
        whole(number)
            .map(Number::from)
            .or_else(|| Number::from_f64(number))
    }

    /// The decimal number a text is, as JavaScript writes one. Rust also
    /// reads "inf" and "nan" as numbers; JavaScript does not.
    fn decimal(text: &str) -> Option<f64> {
        let words = |c: char| c.is_alphabetic() && !matches!(c, 'e' | 'E');
        if text.chars().any(words) {
            return None;
        }
        text.parse().ok()
    }

    /// The infinity a text is read as, by the name JavaScript has for it:
    /// the word itself, or a number too large to be one. JSON has neither,
    /// so only text can be one.
    fn infinity(text: &str) -> Option<&'static str> {
        let text = text.trim();
        let (name, unsigned) = match text.strip_prefix('-') {
            Some(rest) => ("-Infinity", rest),
            None => ("Infinity", text.strip_prefix('+').unwrap_or(text)),
        };
        let infinite = unsigned == "Infinity"
            || (!unsigned.starts_with(['+', '-'])
                && decimal(unsigned).is_some_and(f64::is_infinite));
        infinite.then_some(name)
    }

    /// Query, path and header values arrive as text. Where the schema asks
    /// for a number, a boolean or a list, the text is turned into one
    /// before it is checked; text that is not one is left as it is and
    /// fails the check.
    fn from_text(schema: &'static Schema, value: Value) -> Value {
        let schema = schema.resolved();
        match value {
            Value::String(text) => {
                let numeric = schema.allows(Type::Integer) || schema.allows(Type::Number);
                if let Some(number) = numeric.then(|| number_from_text(&text)).flatten() {
                    return Value::Number(number);
                }
                match text.as_str() {
                    "true" if schema.allows(Type::Boolean) => Value::Bool(true),
                    "false" if schema.allows(Type::Boolean) => Value::Bool(false),
                    // One occurrence of a key that takes a list.
                    _ if schema.allows(Type::Array) => {
                        from_text(schema, Value::Array(vec![Value::String(text)]))
                    }
                    _ => Value::String(text),
                }
            }
            Value::Array(items) => match schema.items {
                Some(item) => Value::Array(
                    items
                        .into_iter()
                        .map(|value| from_text(item, value))
                        .collect(),
                ),
                None => Value::Array(items),
            },
            Value::Object(members) => {
                let mut shaped: Map<String, Value> = members
                    .into_iter()
                    .map(|(name, member)| match schema.property(&name) {
                        Some(property) => {
                            let member = from_text(property, member);
                            (name, member)
                        }
                        None => (name, member),
                    })
                    .collect();
                // No occurrence of a key that takes a list, and has to be
                // there: an empty list, which text cannot say otherwise.
                for name in schema.required {
                    let list = schema
                        .property(name)
                        .is_some_and(|property| property.resolved().allows(Type::Array));
                    if list && !shaped.contains_key(*name) {
                        shaped.insert((*name).to_owned(), Value::Array(Vec::new()));
                    }
                }
                Value::Object(shaped)
            }
            other => other,
        }
    }

    /// The answer to a request that fails validation: which part, and each
    /// issue, in the shape the TypeScript handlers use.
    fn invalid(part: Part, issues: &[Issue]) -> Response {
        let mut error = format!("{}: ", part.prefix());
        for (index, issue) in issues.iter().enumerate() {
            if index > 0 {
                error.push_str(", ");
            }
            for (depth, key) in issue.path.iter().enumerate() {
                if depth > 0 {
                    error.push('.');
                }
                // Writing to a String does not fail.
                let _ = match key.as_str() {
                    Some(name) => write!(error, "{name}"),
                    None => write!(error, "{key}"),
                };
            }
            if !issue.path.is_empty() {
                error.push_str(": ");
            }
            error.push_str(&issue.message);
        }
        let body = serde_json::json!({ "error": error, "in": part.name(), "issues": issues });
        (StatusCode::BAD_REQUEST, axum::Json(body)).into_response()
    }

    /// An answer that is a status and a message.
    fn error(status: StatusCode, message: &str) -> Response {
        (status, axum::Json(serde_json::json!({ "error": message }))).into_response()
    }

    /// Marks the 500 this module answers with: an answer that is one is not
    /// given the headers a handler declared for its own answer.
    #[derive(Debug, Clone, Copy)]
    struct Failed;

    fn internal_error() -> Response {
        let mut response = error(StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error");
        response.extensions_mut().insert(Failed);
        response
    }

    /// The answer to a request that does not reach its handler. In a box:
    /// a response is large, and most requests are not refused.
    #[derive(Debug)]
    pub(super) struct Refused(Box<Response>);

    impl From<Response> for Refused {
        fn from(response: Response) -> Self {
            Self(Box::new(response))
        }
    }

    impl IntoResponse for Refused {
        fn into_response(self) -> Response {
            *self.0
        }
    }

    /// Whether a path, as it was sent, cannot be decoded: a percent sign
    /// that starts no escape, or bytes that are not UTF-8 once decoded.
    fn malformed(path: &str) -> bool {
        let mut decoded = Vec::with_capacity(path.len());
        let mut bytes = path.bytes();
        while let Some(byte) = bytes.next() {
            if byte != b'%' {
                decoded.push(byte);
                continue;
            }
            let digit = |byte: Option<u8>| char::from(byte?).to_digit(16);
            let (Some(high), Some(low)) = (digit(bytes.next()), digit(bytes.next())) else {
                return true;
            };
            // Two hexadecimal digits: at most 255.
            decoded.push(u8::try_from(high * 16 + low).unwrap_or(u8::MAX));
        }
        std::str::from_utf8(&decoded).is_err()
    }

    /// Refuses a request whose path cannot be decoded, before anything
    /// else of it is read: the path is what led to the route.
    pub(super) async fn well_formed(request: axum::extract::Request, next: Next) -> Response {
        if malformed(request.uri().path()) {
            return error(StatusCode::BAD_REQUEST, "Malformed URL path");
        }
        next.run(request).await
    }

    /// A checked value as the type a handler receives.
    fn typed<T: DeserializeOwned>(
        part: Part,
        schema: &'static Schema,
        mut value: Option<Value>,
    ) -> Result<T, Refused> {
        if let Some(value) = value.as_mut() {
            as_javascript(value);
        }
        let issues = issues_of(schema, value.as_ref(), part.is_text());
        if !issues.is_empty() {
            return Err(invalid(part, &issues).into());
        }
        serde_json::from_value(value.unwrap_or(Value::Null)).map_err(|error| {
            // The schema accepted the value and the type did not: the two
            // were generated from the same contract and disagree.
            let part = part.name();
            tracing::error!(part, %error, "a value its schema accepts does not fit its type");
            internal_error().into()
        })
    }

    /// The refusal of a body whose Content-Type does not say it is JSON;
    /// none for a JSON media type: application/json, or a +json subtype.
    /// Without a Content-Type a body is application/octet-stream (RFC 9110,
    /// 8.3), not guessed at.
    fn unsupported_media_type(headers: &HeaderMap) -> Option<Response> {
        let content_type = headers
            .get(axum::http::header::CONTENT_TYPE)
            .map(|value| String::from_utf8_lossy(value.as_bytes()).into_owned())
            .filter(|content_type| !content_type.is_empty());
        let error = match content_type {
            Some(content_type) if is_json_media_type(&content_type) => return None,
            Some(content_type) => {
                format!("Unsupported content type \"{content_type}\": the body has to be JSON")
            }
            None => "No content type: the body has to be JSON".to_owned(),
        };
        let body = serde_json::json!({ "error": error, "in": "content-type", "issues": [] });
        Some((StatusCode::UNSUPPORTED_MEDIA_TYPE, axum::Json(body)).into_response())
    }

    /// The answer to a body that a JSON media type announces and that is
    /// not JSON.
    fn not_json() -> Response {
        let body = serde_json::json!({ "error": "Invalid JSON body", "in": "json", "issues": [] });
        (StatusCode::BAD_REQUEST, axum::Json(body)).into_response()
    }

    /// One operation of the contract: what it takes and what it answers.
    #[derive(Debug)]
    pub(super) struct Operation {
        /// The method and the path, for the log.
        pub(super) name: &'static str,
        pub(super) params: Option<&'static Schema>,
        pub(super) query: Option<&'static Schema>,
        pub(super) body: Option<&'static Schema>,
        pub(super) headers: Option<&'static Schema>,
        pub(super) response: Option<&'static Schema>,
    }

    impl Operation {
        /// The path parameters as the type a handler receives.
        pub(super) fn params<T: DeserializeOwned>(
            &self,
            path: Result<axum::extract::Path<HashMap<String, String>>, PathRejection>,
        ) -> Result<T, Refused> {
            let axum::extract::Path(values) = path.map_err(|rejection| {
                if rejection.status() == StatusCode::BAD_REQUEST {
                    // Not UTF-8 once decoded: answered as the TypeScript
                    // handlers answer it.
                    return error(StatusCode::BAD_REQUEST, "Malformed URL path");
                }
                let operation = self.name;
                tracing::error!(operation, %rejection, "the path parameters cannot be read");
                internal_error()
            })?;
            let schema = self.params.unwrap_or(&Schema::ANY);
            let members = values
                .into_iter()
                .map(|(name, text)| (name, Value::String(text)))
                .collect();
            typed(
                Part::Params,
                schema,
                Some(from_text(schema, Value::Object(members))),
            )
        }

        /// The query string as the type a handler receives. A key that
        /// occurs several times is a list.
        pub(super) fn query<T: DeserializeOwned>(
            &self,
            pairs: Vec<(String, String)>,
        ) -> Result<T, Refused> {
            let schema = self.query.unwrap_or(&Schema::ANY);
            let mut members = Map::new();
            for (name, text) in pairs {
                match members.get_mut(&name) {
                    Some(Value::Array(items)) => items.push(Value::String(text)),
                    Some(existing) => {
                        let first = existing.take();
                        *existing = Value::Array(vec![first, Value::String(text)]);
                    }
                    None => {
                        members.insert(name, Value::String(text));
                    }
                }
            }
            typed(
                Part::Query,
                schema,
                Some(from_text(schema, Value::Object(members))),
            )
        }

        /// The headers of a request as the type a handler receives, by
        /// lower-case name. A header sent several times is one, its values
        /// joined by commas (RFC 9110, 5.3). A byte is the character of the
        /// same number, as JavaScript reads a header: text other than ASCII
        /// is not what a header carries, and is not guessed at.
        pub(super) fn headers<T: DeserializeOwned>(
            &self,
            headers: &HeaderMap,
        ) -> Result<T, Refused> {
            let schema = self.headers.unwrap_or(&Schema::ANY);
            let members = headers
                .keys()
                .map(|name| {
                    let values: Vec<String> = headers
                        .get_all(name)
                        .iter()
                        .map(|value| value.as_bytes().iter().copied().map(char::from).collect())
                        .collect();
                    (name.as_str().to_owned(), Value::String(values.join(", ")))
                })
                .collect();
            typed(
                Part::Headers,
                schema,
                Some(from_text(schema, Value::Object(members))),
            )
        }

        /// The JSON body of a request as the type a handler receives.
        pub(super) fn body<T: DeserializeOwned>(
            &self,
            headers: &HeaderMap,
            bytes: Result<Bytes, BytesRejection>,
        ) -> Result<T, Refused> {
            // A body that cannot be read (it is larger than the server
            // takes, the connection broke): axum's status, as JSON.
            let bytes =
                bytes.map_err(|rejection| error(rejection.status(), &rejection.body_text()))?;
            // As JavaScript reads a body: a byte that is not UTF-8 is U+FFFD.
            let text = String::from_utf8_lossy(&bytes);
            let value = if text.trim().is_empty() {
                // No body, whatever its content type says: checked as a
                // missing value.
                None
            } else {
                if let Some(refusal) = unsupported_media_type(headers) {
                    return Err(refusal.into());
                }
                let value = serde_json::from_str(&text).map_err(|_| not_json())?;
                Some(value)
            };
            typed(Part::Body, self.body.unwrap_or(&Schema::ANY), value)
        }

        /// What a handler returned, as the response of the status of a
        /// success of the operation.
        pub(super) fn respond<T: Serialize>(&self, status: StatusCode, value: &T) -> Response {
            self.answer(status, self.response, value)
        }

        /// A success a handler returned that the operation declares besides
        /// its response, as the response of that status, checked against the
        /// schema the operation declares for it.
        pub(super) fn succeed<T: Serialize>(
            &self,
            status: StatusCode,
            schema: &'static Schema,
            body: &T,
        ) -> Response {
            self.answer(status, Some(schema), body)
        }

        /// A failure outside the contract: logged here, answered as a 500
        /// that says nothing about it.
        pub(super) fn internal(&self, error: &super::InternalError) -> Response {
            let operation = self.name;
            tracing::error!(operation, %error, "a handler failed");
            internal_error()
        }

        /// An error a handler returned, as the response of that status,
        /// checked against the schema the operation declares for it.
        pub(super) fn fail<T: Serialize>(
            &self,
            status: StatusCode,
            schema: &'static Schema,
            body: &T,
        ) -> Response {
            self.answer(status, Some(schema), body)
        }

        /// A value is checked against the schema of its status, then
        /// sent. One the schema rejects is a 500 and is logged, never sent.
        fn answer<T: Serialize>(
            &self,
            status: StatusCode,
            schema: Option<&'static Schema>,
            value: &T,
        ) -> Response {
            let operation = self.name;
            let json = match serde_json::to_value(value) {
                Ok(json) => json,
                Err(error) => {
                    tracing::error!(operation, %error, "the returned value cannot be written as JSON");
                    return internal_error();
                }
            };
            if let Some(issues) = rejected(schema.unwrap_or(&Schema::ANY), &json) {
                tracing::error!(operation, %status, issues, "the returned value does not match its schema");
                return internal_error();
            }
            // Written from the value itself: its members in the order of
            // the type.
            (status, axum::Json(value)).into_response()
        }

        /// An answer with the headers a handler gave for it, checked against
        /// the schema the operation declares for them and each written as
        /// text. Headers the schema rejects are a 500 and are logged, never
        /// sent; so is an answer whose body its schema rejects, which has
        /// none of them.
        pub(super) fn headed<H: Serialize>(
            &self,
            mut answer: Response,
            schema: &'static Schema,
            headers: &H,
        ) -> Response {
            if answer.extensions().get::<Failed>().is_some() {
                return answer;
            }
            let Some(written) = self.written_headers(answer.status(), schema, headers) else {
                return internal_error();
            };
            for (name, value) in written {
                // A header given replaces the answer's own: a content-type
                // says which JSON the body is (see is_json_media_type).
                answer.headers_mut().insert(name, value);
            }
            answer
        }

        /// Headers a handler gave, as they are sent; nothing, and the reason
        /// logged, if they do not fit their schema or cannot be sent.
        fn written_headers<H: Serialize>(
            &self,
            status: StatusCode,
            schema: &'static Schema,
            headers: &H,
        ) -> Option<Vec<(HeaderName, HeaderValue)>> {
            let operation = self.name;
            let json = match serde_json::to_value(headers) {
                Ok(json) => json,
                Err(error) => {
                    tracing::error!(operation, %error, "the returned headers cannot be written as JSON");
                    return None;
                }
            };
            if let Some(issues) = rejected(schema, &json) {
                tracing::error!(operation, %status, issues, "the returned headers do not match their schema");
                return None;
            }
            let Value::Object(members) = json else {
                tracing::error!(operation, %status, "the returned headers are not an object");
                return None;
            };
            let mut written = Vec::with_capacity(members.len());
            for (name, value) in members {
                // As the TypeScript handlers write a value: as text.
                let text = match value {
                    Value::String(text) => text,
                    Value::Number(number) => match number.as_f64() {
                        Some(amount) if number.is_f64() => js_number(amount),
                        _ => number.to_string(),
                    },
                    Value::Bool(flag) => flag.to_string(),
                    Value::Null | Value::Array(_) | Value::Object(_) => {
                        tracing::error!(operation, %status, header = name, "a returned header is not a string, a number or a boolean");
                        return None;
                    }
                };
                // Visible ASCII, with tab and space between, as the
                // TypeScript handlers send (RFC 9110, 5.5: no leading or
                // trailing whitespace, and the bytes 0x80 to 0xFF are opaque
                // data a client cannot read as text). HeaderValue::from_str
                // takes those bytes, and UTF-8 with them.
                let ascii = text.chars().all(|c| c == '\t' || (' '..='~').contains(&c))
                    && !text.starts_with([' ', '\t'])
                    && !text.ends_with([' ', '\t']);
                let (true, Ok(header), Ok(value)) = (
                    ascii,
                    HeaderName::from_bytes(name.as_bytes()),
                    HeaderValue::from_str(&text),
                ) else {
                    tracing::error!(operation, %status, header = name, "a returned header cannot be sent");
                    return None;
                };
                // The body is JSON: a content-type says which.
                if header == axum::http::header::CONTENT_TYPE && !is_json_media_type(&text) {
                    tracing::error!(operation, %status, content_type = text, "the answer has a JSON body, and its content-type is another media type");
                    return None;
                }
                written.push((header, value));
            }
            Some(written)
        }
    }

    /// Whether a content-type names a JSON media type: application/json, or
    /// a subtype with the +json suffix (RFC 6839, 3.1), as
    /// application/problem+json. Type and subtype are case-insensitive
    /// (RFC 9110, 8.3.1); parameters may follow.
    fn is_json_media_type(text: &str) -> bool {
        let essence = text.split(';').next().unwrap_or_default();
        let essence = essence.trim_end_matches([' ', '\t']);
        let Some((kind, subtype)) = essence.split_once('/') else {
            return false;
        };
        let subtype = subtype.to_ascii_lowercase();
        // A subtype is a token (RFC 9110, 5.6.2); the suffix is what follows
        // its last +. 0x60 is the grave accent.
        let token = |c: u8| c.is_ascii_alphanumeric() || b"!#$%&'*+-.^_|~\x60".contains(&c);
        let before = if subtype == "json" {
            Some("")
        } else {
            subtype.strip_suffix("+json")
        };
        kind.eq_ignore_ascii_case("application")
            && before.is_some_and(|before| before.bytes().all(token))
    }

    /// Reads a member that may be absent and whose type has a value for
    /// null of its own: a null that is there is that value, not an absent
    /// member.
    pub(super) fn present_member<'de, T, D>(deserializer: D) -> Result<Option<T>, D::Error>
    where
        T: Deserialize<'de>,
        D: serde::Deserializer<'de>,
    {
        T::deserialize(deserializer).map(Some)
    }

    /// A default the contract gives as JSON, as the type of its member.
    pub(super) fn default_value<T: DeserializeOwned>(json: &str) -> T {
        serde_json::from_str(json).expect("a generated default fits its type")
    }
}
`.trim();

/**
 * `WithHeaders<T, H>`: a public type of the server and the client
 * modules, written when an answer that has a body declares headers.
 */
export const WITH_HEADERS = String.raw`
/// A body and the headers that come with it: an answer that declares
/// headers. A header that is an Option is left out when it is None.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct WithHeaders<T, H> {
    /// The body.
    pub body: T,
    /// The headers, a member each.
    pub headers: H,
}
`.trim();

/** `Event<T>` and `EventStream<T>`: public types, written when a stream uses them. */
export const EVENTS = String.raw`
/// One event of a stream: what it is, and what goes with it on the wire.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct Event<T> {
    /// What the event is.
    pub event: T,
    /// The id of the event. A client that reconnects says which id it saw
    /// last, and the handler continues after it.
    pub id: Option<String>,
    /// How long a client waits before it reconnects.
    pub retry: Option<Duration>,
}

impl<T> Event<T> {
    /// An event without an id.
    #[must_use]
    pub fn new(event: T) -> Self {
        Self {
            event,
            id: None,
            retry: None,
        }
    }

    /// The event with an id.
    #[must_use]
    pub fn with_id(mut self, id: impl Into<String>) -> Self {
        self.id = Some(id.into());
        self
    }

    /// The event with the time a client waits before it reconnects.
    #[must_use]
    pub fn with_retry(mut self, retry: Duration) -> Self {
        self.retry = Some(retry);
        self
    }
}

impl<T> From<T> for Event<T> {
    fn from(event: T) -> Self {
        Self::new(event)
    }
}

/// What the handler of a stream returns: its events, each one an event or
/// the failure that ends the stream.
pub type EventStream<T> = Pin<Box<dyn Stream<Item = Result<Event<T>, InternalError>> + Send>>;
`.trim();

/** The private module that writes event streams, when the contract has one. */
export const STREAMS = String.raw`
/// Writes what the handler of a stream yields as server-sent events. Like
/// the runtime, not part of the module's API.
mod streams {
    use std::convert::Infallible;
    use std::pin::Pin;
    use std::task::{Context, Poll};
    use std::time::Duration;

    use axum::http::HeaderMap;
    use axum::response::sse::{self, KeepAlive, Sse};
    use axum::response::{IntoResponse, Response};
    use futures_core::Stream;
    use serde::Serialize;

    use super::runtime::{self, Schema};
    use super::{Event, EventStream};

    /// An event a stream declares. It is written as its data; its name
    /// and the schema of that data are known from which event it is.
    pub(super) trait Declared: Serialize {
        fn name(&self) -> &'static str;
        fn schema(&self) -> &'static Schema;
    }

    /// The id of the last event a client that reconnects has seen.
    pub(super) fn last_event_id(headers: &HeaderMap) -> Option<String> {
        let id = headers.get("last-event-id")?.to_str().ok()?;
        Some(id.to_owned())
    }

    /// The events a handler yields, as the response of the stream. With an
    /// interval, a stream that is silent for that long sends a comment.
    pub(super) fn respond<T: Declared + Send + 'static>(
        operation: &'static str,
        events: EventStream<T>,
        keep_alive: Option<Duration>,
    ) -> Response {
        let frames = Sse::new(Frames {
            operation,
            events: Some(events),
        });
        match keep_alive {
            Some(interval) => frames
                .keep_alive(KeepAlive::new().interval(interval).text("keep-alive"))
                .into_response(),
            None => frames.into_response(),
        }
    }

    /// One event in the framing of text/event-stream, if its data fits
    /// the schema the stream declares for it. One that does not is
    /// reported and not written.
    fn frame<T: Declared>(operation: &'static str, sent: &Event<T>) -> Option<sse::Event> {
        let event = sent.event.name();
        // Checked as a value, written from the event: its members in the
        // order of the type.
        let written = serde_json::to_value(&sent.event).and_then(|value| {
            let issues = runtime::rejected(sent.event.schema(), &value);
            Ok((issues, serde_json::to_string(&sent.event)?))
        });
        let data = match written {
            Ok((None, data)) => data,
            Ok((Some(issues), _)) => {
                tracing::error!(
                    operation,
                    event,
                    issues,
                    "an event does not match its schema"
                );
                return None;
            }
            Err(error) => {
                tracing::error!(operation, event, %error, "an event cannot be written as JSON");
                return None;
            }
        };
        let mut frame = sse::Event::default().event(event);
        if let Some(id) = &sent.id {
            // A line break would end the field, and the frame with it.
            if id.contains(['\n', '\r']) {
                tracing::error!(operation, event, id, "the id of an event has a line break");
                return None;
            }
            frame = frame.id(id);
        }
        if let Some(retry) = sent.retry {
            frame = frame.retry(retry);
        }
        Some(frame.data(data))
    }

    /// The frames of a stream. A stream has no status once it has begun:
    /// when the handler fails, or yields an event that is not written, a
    /// comment tells the client so and the stream ends.
    struct Frames<T> {
        operation: &'static str,
        /// Gone once the stream has ended.
        events: Option<EventStream<T>>,
    }

    impl<T: Declared> Stream for Frames<T> {
        type Item = Result<sse::Event, Infallible>;

        fn poll_next(self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<Option<Self::Item>> {
            let frames = self.get_mut();
            let Some(events) = frames.events.as_mut() else {
                return Poll::Ready(None);
            };
            let Poll::Ready(next) = events.as_mut().poll_next(context) else {
                return Poll::Pending;
            };
            let frame = match next {
                Some(Ok(event)) => frame(frames.operation, &event),
                Some(Err(error)) => {
                    let operation = frames.operation;
                    tracing::error!(operation, %error, "the handler of a stream failed");
                    None
                }
                None => {
                    frames.events = None;
                    return Poll::Ready(None);
                }
            };
            Poll::Ready(Some(Ok(frame.unwrap_or_else(|| {
                frames.events = None;
                sse::Event::default().comment("error")
            }))))
        }
    }
}
`.trim();
