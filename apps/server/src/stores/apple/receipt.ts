import { Asn1Error, TAG, bytesEqual, child, int, octets, oid, parseAsn1, text, type Asn1 } from "./asn1.js";
import { JwsError, parseCert, rawSignature, type Cert } from "./jws.js";

/** One in-app purchase record of a StoreKit 1 app receipt. */
export interface ReceiptInApp {
  productId: string;
  transactionId: string;
  originalTransactionId: string;
  quantity: number;
  purchaseDate: Date;
  originalPurchaseDate: Date | null;
  expiresDate: Date | null;
  cancellationDate: Date | null;
  isTrialPeriod: boolean;
  isInIntroOfferPeriod: boolean;
}

export interface AppReceipt {
  /** "Production", "ProductionSandbox" or "Xcode" (attribute 0; absent in very old receipts). */
  environment: string | null;
  bundleId: string;
  applicationVersion: string | null;
  originalApplicationVersion: string | null;
  inApp: ReceiptInApp[];
}

const OID_SIGNED_DATA = "1.2.840.113549.1.7.2";

/** Receipt attribute SEQUENCE { type INTEGER, version INTEGER, value OCTET STRING } as [type, value]. */
function attributes(set: Asn1): [number, Uint8Array][] {
  if (set.tag !== TAG.SET) throw new Asn1Error("Receipt payload is not a SET");
  return set.children.filter((a) => a.tag === TAG.SEQUENCE && a.children.length >= 3).map((a) => [int(child(a, 0)), octets(child(a, 2))]);
}

/** Attribute values are themselves DER (UTF8String, IA5String or INTEGER). */
const str = (v: Uint8Array) => text(parseAsn1(v));
const num = (v: Uint8Array) => int(parseAsn1(v));
const date = (v: Uint8Array) => {
  const s = str(v);
  if (!s) return null;
  const d = new Date(s.replace(/ Etc\/GMT$/, "Z"));
  return Number.isNaN(d.getTime()) ? null : d;
};

function inApp(value: Uint8Array): ReceiptInApp {
  const r: Partial<ReceiptInApp> = { quantity: 1, isTrialPeriod: false, isInIntroOfferPeriod: false, expiresDate: null, cancellationDate: null, originalPurchaseDate: null };
  for (const [type, v] of attributes(parseAsn1(value))) {
    switch (type) {
      case 1701: r.quantity = num(v); break;
      case 1702: r.productId = str(v); break;
      case 1703: r.transactionId = str(v); break;
      case 1704: r.purchaseDate = date(v) ?? undefined; break;
      case 1705: r.originalTransactionId = str(v); break;
      case 1706: r.originalPurchaseDate = date(v); break;
      case 1708: r.expiresDate = date(v); break;
      case 1712: r.cancellationDate = date(v); break;
      case 1713: r.isTrialPeriod = num(v) === 1; break;
      case 1719: r.isInIntroOfferPeriod = num(v) === 1; break;
    }
  }
  if (!r.productId || !r.transactionId || !r.purchaseDate) throw new Asn1Error("In-app record is missing required fields");
  r.originalTransactionId ||= r.transactionId;
  return r as ReceiptInApp;
}

/**
 * Parses a base64-decoded StoreKit 1 app receipt: a PKCS#7 SignedData whose content is a SET of receipt attributes.
 * The PKCS#7 signature is not checked here; see index.ts for when a parsed receipt is trusted.
 */
export function parseAppReceipt(der: Uint8Array): AppReceipt {
  const ci = parseAsn1(der);
  if (ci.tag !== TAG.SEQUENCE || oid(child(ci, 0)) !== OID_SIGNED_DATA) throw new Asn1Error("Not a PKCS#7 signed receipt");
  const signedData = child(child(ci, 1), 0);
  const encap = signedData.children.find((c, i) => i > 0 && c.tag === TAG.SEQUENCE && c.children[0]?.tag === TAG.OID);
  const content = encap?.children[1];
  if (!content) throw new Asn1Error("The receipt has no content");
  const payload = parseAsn1(octets(child(content, 0)));
  const r: AppReceipt = { environment: null, bundleId: "", applicationVersion: null, originalApplicationVersion: null, inApp: [] };
  for (const [type, v] of attributes(payload)) {
    switch (type) {
      case 0: r.environment = str(v); break;
      case 2: r.bundleId = str(v); break;
      case 3: r.applicationVersion = str(v); break;
      case 17: r.inApp.push(inApp(v)); break;
      case 19: r.originalApplicationVersion = str(v); break;
    }
  }
  if (!r.bundleId) throw new Asn1Error("The receipt has no bundle id");
  return r;
}

const OID_RSA = "1.2.840.113549.1.1.1";
const OID_EC = "1.2.840.10045.2.1";
const OID_MESSAGE_DIGEST = "1.2.840.113549.1.9.4";
const DIGESTS: Record<string, string> = {
  "1.3.14.3.2.26": "SHA-1", "2.16.840.1.101.3.4.2.1": "SHA-256", "2.16.840.1.101.3.4.2.2": "SHA-384", "2.16.840.1.101.3.4.2.3": "SHA-512",
};
const CURVE_SIZES: Record<string, number> = { "P-256": 32, "P-384": 48, "P-521": 66 };
/** Xcode signs with one signer; a few more are tolerated, never an unbounded number of signature checks. */
const MAX_SIGNERS = 4;
const copy = (b: Uint8Array) => new Uint8Array(b);

async function verifyWith(cert: Cert, hash: string, signature: Uint8Array, data: Uint8Array): Promise<boolean> {
  if (cert.keyAlg === OID_RSA) {
    const key = await crypto.subtle.importKey("spki", copy(cert.spki), { name: "RSASSA-PKCS1-v1_5", hash }, false, ["verify"]);
    return crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, copy(signature), copy(data));
  }
  if (cert.keyAlg === OID_EC && cert.curve) {
    const key = await crypto.subtle.importKey("spki", copy(cert.spki), { name: "ECDSA", namedCurve: cert.curve.name }, false, ["verify"]);
    return crypto.subtle.verify({ name: "ECDSA", hash }, key, copy(rawSignature(signature, CURVE_SIZES[cert.curve.name]!)), copy(data));
  }
  return false;
}

/**
 * Whether a StoreKit 1 receipt's PKCS#7 signature was made by one of the `trusted` certificates (DER), valid at `now`.
 * Xcode's StoreKit testing signs local receipts with its own self-signed certificate, so only a certificate the
 * operator saved on the app (`credentials.xcode_certificate`) can make such a receipt trusted; the certificates the
 * receipt carries are never trusted by themselves. Signed attributes, when present, must hold the content's digest.
 */
export async function receiptSignedBy(der: Uint8Array, trusted: Uint8Array[], now: Date): Promise<boolean> {
  const certs: Cert[] = trusted.flatMap((d) => { try { return [parseCert(d)]; } catch { return []; } });
  if (!certs.length) return false;
  try {
    const ci = parseAsn1(der);
    if (ci.tag !== TAG.SEQUENCE || oid(child(ci, 0)) !== OID_SIGNED_DATA) return false;
    const sd = child(child(ci, 1), 0);
    const encap = sd.children.find((c, i) => i > 0 && c.tag === TAG.SEQUENCE && c.children[0]?.tag === TAG.OID);
    const contentNode = encap?.children[1];
    if (!contentNode) return false;
    const content = octets(child(contentNode, 0));
    const signerInfos = sd.children[sd.children.length - 1];
    if (!signerInfos || signerInfos.tag !== TAG.SET || signerInfos.cls !== 0 || signerInfos.children.length > MAX_SIGNERS) return false;
    const digests = new Map<string, Uint8Array>();
    const digestOf = async (hash: string) => {
      let d = digests.get(hash);
      if (!d) { d = new Uint8Array(await crypto.subtle.digest(hash, copy(content))); digests.set(hash, d); }
      return d;
    };
    for (const si of signerInfos.children) {
      // SignerInfo: version, sid, digestAlgorithm, [0] signedAttrs?, signatureAlgorithm, signature, [1] unsignedAttrs?
      const sid = child(si, 1);
      const hash = DIGESTS[oid(child(child(si, 2), 0))];
      if (!hash) continue;
      const attrs: Asn1 | undefined = si.children[3]?.cls === 2 && si.children[3].tag === 0 ? si.children[3] : undefined;
      const signature = child(si, attrs ? 5 : 4);
      if (signature.tag !== TAG.OCTET_STRING) continue;
      let data = content;
      if (attrs) {
        const md = attrs.children.find((a) => oid(child(a, 0)) === OID_MESSAGE_DIGEST);
        const want = md ? octets(child(child(md, 1), 0)) : null;
        if (!want || !bytesEqual(want, await digestOf(hash))) continue;
        // The signature covers the attributes DER-encoded as a SET, not with their [0] IMPLICIT tag.
        data = copy(attrs.raw);
        data[0] = 0x31;
      }
      // sid is IssuerAndSerialNumber; a SubjectKeyIdentifier sid ([0]) matches no saved certificate here.
      if (sid.tag !== TAG.SEQUENCE) continue;
      const issuer = child(sid, 0).raw, serial = child(sid, 1).value;
      for (const cert of certs) {
        if (!bytesEqual(cert.issuer, issuer) || !bytesEqual(cert.serial, serial)) continue;
        if (now < cert.notBefore || now > cert.notAfter) continue;
        if (await verifyWith(cert, hash, octets(signature), data)) return true;
      }
    }
  } catch (e) {
    if (e instanceof Asn1Error || e instanceof JwsError || e instanceof DOMException || e instanceof TypeError) return false;
    throw e;
  }
  return false;
}
