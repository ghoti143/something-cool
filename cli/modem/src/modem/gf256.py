"""GF(2^8) arithmetic and a Reed-Solomon codec built on it.

Why Reed-Solomon: an acoustic channel fails in bursts (a deep spectral null
kills the same carriers symbol after symbol; a click wipes one whole OFDM
symbol).  RS works on bytes, so a burst that ruins 8 bits of one byte costs
exactly one "symbol error", and the code corrects any nsym/2 of them per
codeword no matter how they are arranged.

Conventions (the same as CCSDS / QR-code style RS, so results can be checked
against other implementations):
  field polynomial  x^8 + x^4 + x^3 + x^2 + 1   (0x11d), generator alpha = 2
  code generator    g(x) = prod_{i=0}^{nsym-1} (x - alpha^i)
  a codeword is [data bytes..., parity bytes...], first byte = highest degree
"""
import numpy as np

PRIM = 0x11D

# exp table is doubled so EXP[LOG[a] + LOG[b]] needs no modulo.
EXP = np.zeros(512, dtype=np.int64)
LOG = np.zeros(256, dtype=np.int64)
_x = 1
for _i in range(255):
    EXP[_i] = _x
    LOG[_x] = _i
    _x <<= 1
    if _x & 0x100:
        _x ^= PRIM
EXP[255:510] = EXP[:255]
# Plain lists are several times faster than numpy scalars inside the
# Berlekamp-Massey loop, which is inherently sequential.
_E = EXP.tolist()
_L = LOG.tolist()


def mul(a, b):
    """Field product; works on ints or numpy arrays (broadcasting)."""
    a = np.asarray(a, dtype=np.int64)
    b = np.asarray(b, dtype=np.int64)
    return np.where((a == 0) | (b == 0), 0, EXP[LOG[a] + LOG[b]])


def div(a, b):
    a = np.asarray(a, dtype=np.int64)
    b = np.asarray(b, dtype=np.int64)
    if np.any(b == 0):
        raise ZeroDivisionError("division by zero in GF(256)")
    return np.where(a == 0, 0, EXP[(LOG[a] - LOG[b]) % 255])


def inv(a):
    return div(1, a)


def power(a, n):
    a = int(a)
    if a == 0:
        return 0 if n else 1
    return _E[(_L[a] * n) % 255]


def _smul(a, b):
    """Scalar product on Python ints (hot path of Berlekamp-Massey)."""
    if a == 0 or b == 0:
        return 0
    return _E[_L[a] + _L[b]]


class DecodeFailure(Exception):
    """More errors than the code can correct (and it noticed)."""


class RS:
    """Systematic Reed-Solomon code with `nsym` parity bytes.

    Corrects up to nsym // 2 byte errors in a codeword of at most 255 bytes.
    Shorter codewords ("shortened codes") are simply codewords whose missing
    leading data bytes are zero and never sent.
    """

    def __init__(self, nsym):
        if not 2 <= nsym <= 254:
            raise ValueError("nsym must be in 2..254")
        self.nsym = nsym
        self.t = nsym // 2
        g = [1]
        for i in range(nsym):
            # multiply g by (x - alpha^i); minus is plus in characteristic 2
            a = _E[i]
            ng = g + [0]
            for j in range(len(g)):
                ng[j + 1] ^= _smul(g[j], a)
            g = ng
        self.gen = np.array(g, dtype=np.int64)  # descending powers, gen[0] == 1
        self._syn_cache = {}

    # ---------------------------------------------------------------- encode
    def encode(self, msgs):
        """Append parity. `msgs` is bytes or a uint8 array [m, k]; returns [m, k+nsym].

        All m codewords run through the division register together, so the
        Python loop is over k (at most 253), not over the amount of data.
        """
        single = isinstance(msgs, (bytes, bytearray))
        a = np.frombuffer(bytes(msgs), dtype=np.uint8)[None, :] if single else np.asarray(msgs)
        a = a.astype(np.int64)
        m, k = a.shape
        if k + self.nsym > 255:
            raise ValueError("codeword longer than 255 bytes")
        par = np.zeros((m, self.nsym), dtype=np.int64)
        glog = LOG[self.gen[1:]]  # generator coefficients are never zero
        for i in range(k):
            fb = a[:, i] ^ par[:, 0]
            par[:, :-1] = par[:, 1:]
            par[:, -1] = 0
            nz = fb != 0
            if nz.any():
                par[nz] ^= EXP[LOG[fb[nz]][:, None] + glog[None, :]]
        out = np.concatenate([a, par], axis=1).astype(np.uint8)
        return out[0].tobytes() if single else out

    # ------------------------------------------------------------- syndromes
    def syndromes(self, cw):
        """S_j = c(alpha^j) for every codeword at once. cw: [m, n] -> [m, nsym]."""
        cw = np.asarray(cw).astype(np.int64)
        m, n = cw.shape
        key = n
        if key not in self._syn_cache:
            deg = np.arange(n - 1, -1, -1)  # degree of each byte position
            self._syn_cache[key] = (np.arange(self.nsym)[:, None] * deg[None, :]) % 255
        pw = self._syn_cache[key]  # [nsym, n]
        syn = np.zeros((m, self.nsym), dtype=np.int64)
        lg = LOG[cw]
        nz = cw != 0
        # chunk over codewords to keep the [chunk, nsym, n] temporary small
        step = max(1, 2_000_000 // (self.nsym * n))
        for s in range(0, m, step):
            terms = EXP[lg[s:s + step, None, :] + pw[None, :, :]]
            terms *= nz[s:s + step, None, :]
            syn[s:s + step] = np.bitwise_xor.reduce(terms, axis=2)
        return syn

    # ---------------------------------------------------------------- decode
    @staticmethod
    def _locator(S):
        """Berlekamp-Massey: shortest LFSR that generates the sequence S.

        Returns the error locator Lambda(x) = prod (1 - X_i x) in ascending
        powers, and its claimed number of errors L.
        """
        C = [1]
        B = [1]
        L = 0
        m = 1
        b = 1
        for n in range(len(S)):
            d = S[n]
            for i in range(1, L + 1):
                if i < len(C) and C[i] and S[n - i]:
                    d ^= _E[_L[C[i]] + _L[S[n - i]]]
            if d == 0:
                m += 1
                continue
            coef = _E[(_L[d] - _L[b]) % 255]
            T = C[:] if 2 * L <= n else None
            if len(C) < len(B) + m:
                C = C + [0] * (len(B) + m - len(C))
            for i, bv in enumerate(B):
                if bv:
                    C[i + m] ^= _E[_L[coef] + _L[bv]]
            if T is not None:
                L = n + 1 - L
                B = T
                b = d
                m = 1
            else:
                m += 1
        while len(C) > 1 and C[-1] == 0:
            C.pop()
        return C, L

    @staticmethod
    def _polymul(a, b, limit):
        """Product of two ascending-power polynomials, truncated to `limit` terms."""
        out = [0] * min(limit, len(a) + len(b) - 1)
        for i, av in enumerate(a):
            if av:
                la = _L[av]
                for j in range(min(len(b), len(out) - i)):
                    if b[j]:
                        out[i + j] ^= _E[la + _L[b[j]]]
        return out

    def _correct_one(self, cw, S, erasures=()):
        """Fix one codeword in place given its (non-zero) syndromes.

        `erasures` are byte indices the caller already distrusts.  A known
        bad position costs one parity byte to fill in; an unknown error costs
        two (one to find it, one to fix it).  So with e erasures the code
        still corrects (nsym - e) // 2 further errors.
        Returns the list of byte indices that were touched.
        """
        n = len(cw)
        nsym = self.nsym
        Sl = S.tolist()
        era_degs = [n - 1 - int(i) for i in erasures]
        ne = len(era_degs)
        if ne > nsym:
            raise DecodeFailure("more erasures than parity bytes")
        gamma = [1]                       # erasure locator, prod (1 - X x)
        for dg in era_degs:
            gamma = self._polymul(gamma, [1, _E[dg]], nsym + 1)
        if ne:
            # "Forney syndromes": multiplying by the erasure locator removes
            # the erasures' contribution, leaving a sequence that depends
            # only on the unknown errors.
            T = self._polymul(Sl, gamma, nsym)
            T = (T + [0] * nsym)[ne:nsym]
        else:
            T = Sl
        lam, L = self._locator(T)
        if 2 * L > nsym - ne or len(lam) - 1 != L:
            raise DecodeFailure("too many errors")
        # Chien search: Lambda(alpha^-p) == 0  <=>  error at degree p.
        degs = []
        if L:
            lam_a = np.array(lam, dtype=np.int64)
            idx = np.nonzero(lam_a)[0]
            p = np.arange(n)
            vals = np.bitwise_xor.reduce(
                EXP[(LOG[lam_a[idx]][None, :] - p[:, None] * idx[None, :]) % 255], axis=1)
            degs = np.nonzero(vals == 0)[0].tolist()
            if len(degs) != L or set(degs) & set(era_degs):
                # roots outside the (shortened) codeword, or repeated roots
                raise DecodeFailure("locator has the wrong number of roots")
        # Forney: Omega = S * Psi mod x^nsym, e = X * Omega(1/X) / Psi'(1/X),
        # where Psi locates errors and erasures together.
        psi = self._polymul(lam, gamma, nsym + 1)
        omega = self._polymul(Sl, psi, nsym)
        touched = []
        for dg in degs + era_degs:
            xinv = (255 - dg) % 255       # log of X^-1
            num = 0
            for i, ov in enumerate(omega):
                if ov:
                    num ^= _E[(_L[ov] + xinv * i) % 255]
            den = 0
            for i in range(1, len(psi), 2):   # formal derivative keeps odd terms
                if psi[i]:
                    den ^= _E[(_L[psi[i]] + xinv * (i - 1)) % 255]
            if den == 0:
                raise DecodeFailure("zero derivative")
            mag = 0 if num == 0 else _E[(_L[num] - _L[den] + dg) % 255]
            cw[n - 1 - dg] ^= mag
            touched.append(n - 1 - dg)
        return touched

    def erasure_steps(self):
        """How many of the least reliable bytes to erase on successive tries.

        Always leaves 16 parity bytes for unknown errors: with fewer, a badly
        damaged block could be "corrected" into a different valid codeword.
        """
        top = max(0, self.nsym - 16)
        return sorted({0, top // 3, 2 * top // 3, top})

    def decode(self, cws, reliability=None):
        """Correct codewords. Accepts bytes (one codeword) or uint8 [m, n].

        Returns (corrected, nerr) where nerr[i] is the number of bytes
        changed in codeword i, or -1 if that codeword was beyond repair (it
        is then returned unchanged).  For a single `bytes` input, returns
        (data_bytes, nerr) and raises DecodeFailure instead of returning -1.

        `reliability` (same shape, larger = more trustworthy) enables a
        second chance: if plain decoding fails, the least reliable bytes are
        declared erasures and decoding is retried with more and more of them.
        """
        single = isinstance(cws, (bytes, bytearray))
        a = np.frombuffer(bytes(cws), dtype=np.uint8)[None, :] if single else np.asarray(cws)
        a = a.astype(np.uint8).copy()
        m, n = a.shape
        if n > 255 or n <= self.nsym:
            raise ValueError("bad codeword length")
        syn = self.syndromes(a)
        nerr = np.zeros(m, dtype=np.int64)
        steps = self.erasure_steps() if reliability is not None else [0]
        for i in np.nonzero(syn.any(axis=1))[0]:
            order = np.argsort(reliability[i], kind="stable") if reliability is not None else None
            nerr[i] = -1
            for ne in steps:
                trial = a[i].astype(np.int64)
                try:
                    self._correct_one(trial, syn[i], order[:ne] if ne else ())
                    # Belt and braces: the repaired word must be a real codeword.
                    if self.syndromes(trial[None, :]).any():
                        raise DecodeFailure("correction did not converge")
                except DecodeFailure:
                    continue
                nerr[i] = int(np.count_nonzero(trial != a[i]))
                a[i] = trial
                break
        if single:
            if nerr[0] < 0:
                raise DecodeFailure("uncorrectable codeword")
            return a[0, :n - self.nsym].tobytes(), int(nerr[0])
        return a, nerr
