type Token =
	| { type: "num"; value: number }
	| { type: "ident"; value: string }
	| { type: "op"; value: string }
	| { type: "lparen" }
	| { type: "rparen" }
	| { type: "comma" };

const CONSTANTS: Record<string, number> = {
	pi: Math.PI,
	PI: Math.PI,
	e: Math.E,
	E: Math.E,
	tau: Math.PI * 2,
};

const FUNCTIONS: Record<string, (...args: number[]) => number> = {
	sin: Math.sin,
	cos: Math.cos,
	tan: Math.tan,
	asin: Math.asin,
	acos: Math.acos,
	atan: Math.atan,
	sinh: Math.sinh,
	cosh: Math.cosh,
	tanh: Math.tanh,
	sqrt: Math.sqrt,
	abs: Math.abs,
	ln: Math.log,
	log: Math.log10,
	log10: Math.log10,
	log2: Math.log2,
	exp: Math.exp,
	floor: Math.floor,
	ceil: Math.ceil,
	round: Math.round,
	sign: Math.sign,
	min: Math.min,
	max: Math.max,
	pow: Math.pow,
};

function tokenize(expr: string): Token[] {
	const tokens: Token[] = [];
	let i = 0;
	while (i < expr.length) {
		const ch = expr[i]!;
		if (/\s/.test(ch)) {
			i++;
			continue;
		}
		if (/[0-9.]/.test(ch)) {
			const start = i;
			while (i < expr.length && /[0-9.eE]/.test(expr[i]!)) {
				if ((expr[i] === "e" || expr[i] === "E") && (expr[i + 1] === "+" || expr[i + 1] === "-")) {
					i += 2;
				} else {
					i++;
				}
			}
			const raw = expr.slice(start, i);
			const num = Number(raw);
			if (!Number.isFinite(num)) throw new Error(`Invalid number "${raw}".`);
			tokens.push({ type: "num", value: num });
			continue;
		}
		if (/[A-Za-z_]/.test(ch)) {
			const start = i;
			while (i < expr.length && /[A-Za-z0-9_]/.test(expr[i]!)) i++;
			tokens.push({ type: "ident", value: expr.slice(start, i) });
			continue;
		}
		if (ch === "(") {
			tokens.push({ type: "lparen" });
			i++;
			continue;
		}
		if (ch === ")") {
			tokens.push({ type: "rparen" });
			i++;
			continue;
		}
		if (ch === ",") {
			tokens.push({ type: "comma" });
			i++;
			continue;
		}
		if ("+-*/^".includes(ch)) {
			tokens.push({ type: "op", value: ch });
			i++;
			continue;
		}
		throw new Error(`Unexpected character "${ch}" in expression "${expr}".`);
	}
	return tokens;
}

export type MathEvaluator = (vars: Record<string, number>) => number;

export function compileMathExpression(expr: string, allowedVars: string[]): MathEvaluator {
	const trimmed = expr.trim();
	if (!trimmed) throw new Error("Expression must not be empty.");
	const tokens = tokenize(trimmed);
	const allowed = new Set(allowedVars);
	let pos = 0;

	const peek = () => tokens[pos];
	const consume = () => tokens[pos++];

	function parseExpr(): MathEvaluator {
		let left = parseTerm();
		while (peek()?.type === "op" && (peek() as { value: string }).value === "+" || peek()?.type === "op" && (peek() as { value: string }).value === "-") {
			const op = (consume() as { value: string }).value;
			const right = parseTerm();
			const prev = left;
			left = op === "+" ? (v) => prev(v) + right(v) : (v) => prev(v) - right(v);
		}
		return left;
	}

	function parseTerm(): MathEvaluator {
		let left = parsePower();
		while (true) {
			const next = peek();
			if (next?.type === "op" && (next.value === "*" || next.value === "/")) {
				consume();
				const right = parsePower();
				const prev = left;
				left = next.value === "*" ? (v) => prev(v) * right(v) : (v) => prev(v) / right(v);
			} else if (next?.type === "ident" || next?.type === "lparen") {
				// Support implicit multiplication like `2x` or `2(x+1)`
				const right = parsePower();
				const prev = left;
				left = (v) => prev(v) * right(v);
			} else {
				break;
			}
		}
		return left;
	}

	function parsePower(): MathEvaluator {
		const base = parseUnary();
		if (peek()?.type === "op" && (peek() as { value: string }).value === "^") {
			consume();
			const exp = parsePower();
			return (v) => Math.pow(base(v), exp(v));
		}
		return base;
	}

	function parseUnary(): MathEvaluator {
		const next = peek();
		if (next?.type === "op" && (next.value === "-" || next.value === "+")) {
			consume();
			const inner = parseUnary();
			return next.value === "-" ? (v) => -inner(v) : inner;
		}
		return parsePrimary();
	}

	function parsePrimary(): MathEvaluator {
		const tok = consume();
		if (!tok) throw new Error(`Unexpected end of expression "${expr}".`);
		if (tok.type === "num") return () => tok.value;
		if (tok.type === "lparen") {
			const inner = parseExpr();
			const close = consume();
			if (close?.type !== "rparen") throw new Error(`Unclosed parenthesis in expression "${expr}".`);
			return inner;
		}
		if (tok.type === "ident") {
			if (peek()?.type === "lparen") {
				const fn = FUNCTIONS[tok.value];
				if (!fn) throw new Error(`Unknown function "${tok.value}" in expression "${expr}".`);
				consume(); // lparen
				const args: MathEvaluator[] = [];
				if (peek()?.type !== "rparen") {
					args.push(parseExpr());
					while (peek()?.type === "comma") {
						consume();
						args.push(parseExpr());
					}
				}
				const close = consume();
				if (close?.type !== "rparen") throw new Error(`Unclosed parenthesis in call "${tok.value}(...)" in "${expr}".`);
				return (v) => fn(...args.map((a) => a(v)));
			}
			if (tok.value in CONSTANTS) {
				const c = CONSTANTS[tok.value]!;
				return () => c;
			}
			if (allowed.has(tok.value)) {
				const name = tok.value;
				return (v) => v[name] ?? NaN;
			}
			throw new Error(`Unknown identifier "${tok.value}" in expression "${expr}". Allowed variables: ${allowedVars.join(", ")}.`);
		}
		throw new Error(`Unexpected token in expression "${expr}".`);
	}

	const evaluator = parseExpr();
	if (pos < tokens.length) {
		throw new Error(`Unexpected trailing syntax in expression "${expr}".`);
	}
	return evaluator;
}
