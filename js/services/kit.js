// ─────────────────────────────────────────────────────────────────────────────
// Kit entreprise : base magasins de tous les secteurs + catalogue + profil, publié une fois
// en ligne, CHIFFRÉ avec un code entreprise. Un collègue se connecte, tape le code, choisit
// son secteur : l'appli télécharge, déchiffre et ne garde que ses magasins.
// Le code ne quitte jamais les appareils ; le serveur ne stocke que du contenu illisible.
// ─────────────────────────────────────────────────────────────────────────────
import { db, enregistrerProfil, getSettings, saveSettings } from '../db.js';
import * as nuage from './nuage.js';
import * as C from './chiffrement.js';
import { appliquerBase } from './excel.js';
import { importer } from './backup.js';

const ID = 'equipe';
const TAILLE = 800000;          // caractères par morceau envoyé
const enc = new TextEncoder(), dec = new TextDecoder();

async function aesDe(brute) { return crypto.subtle.importKey('raw', brute, 'AES-GCM', false, ['encrypt', 'decrypt']); }

// ── Lecture ──────────────────────────────────────────────────────────────────
export async function infoKit() {
  const r = await nuage.appelRest(`/rest/v1/cap_kit?id=eq.${ID}&select=version,sel,iv_cle,cle,iv,nb,modifie,auteur`);
  return r?.[0] || null;
}
async function ouvrirCle(info, code) {
  return C.deballer({ sel: info.sel, iv: info.iv_cle, cle: info.cle }, code.trim());
}
async function telecharger(info, brute) {
  const parts = await nuage.appelRest(`/rest/v1/cap_kit_morceaux?kit=eq.${ID}&version=eq.${encodeURIComponent(info.version)}&select=n,data&order=n.asc`);
  if (!parts || parts.length !== info.nb) throw new Error('Kit incomplet en ligne : réessaie dans un instant');
  const data = parts.map(p => p.data).join('');
  const clair = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: C.deB64(info.iv) }, await aesDe(brute), C.deB64(data));
  return JSON.parse(dec.decode(clair));
}

// Rejoindre l'équipe avec le code entreprise : renvoie le kit (pour choisir son secteur)
export async function ouvrirKit(code, { codeOk } = {}) {
  const info = await infoKit();
  if (!info) throw new Error('Aucun kit entreprise publié pour l\'instant');
  const brute = await ouvrirCle(info, code);
  if (!brute) throw new Error('Code entreprise incorrect');
  codeOk?.();
  const kit = await telecharger(info, brute);
  return { kit, brute, version: info.version };
}

// Applique le kit : profil, catalogue, et les magasins des secteurs / départements choisis
export async function appliquerKit(kit, choix) {
  const deps = new Set(choix.departements);
  const f = { Magasins: [], Contacts: [], Implantations: [], 'Saison précédente': [] };
  for (const s of choix.secteurs) {
    const sec = kit.secteurs[s]; if (!sec) continue;
    const mags = sec.feuilles.Magasins.filter(m => !deps.size || deps.has(m['Département']));
    const ids = new Set(mags.map(m => m.ID));
    f.Magasins.push(...mags);
    for (const k of ['Contacts', 'Implantations', 'Saison précédente']) f[k].push(...(sec.feuilles[k] || []).filter(r => ids.has(r['ID magasin'])));
  }
  await enregistrerProfil({ ...kit.profil, departements: [...deps].sort() });
  if (kit.catalogue) {
    const json = JSON.stringify({ format: 'cap-secteur', type: 'catalogue', version: kit.version, date: kit.date, data: kit.catalogue });
    await importer({ text: async () => json }, 'fusion');
  }
  const s = await getSettings();
  if (!s.departements?.length) await saveSettings({ departements: [...deps].sort() });
  const r = await appliquerBase(f);
  return { magasins: r.magasins };
}

// Mémorise l'adhésion (synchronisée, chiffrée, entre les appareils de l'utilisateur)
export async function memoriser(brute, version, choix) {
  await db.put('reglages', { cle: 'kit', valeur: { cle: Array.from(brute), version, ...choix, maj: new Date().toISOString() } });
}
export const adhesion = async () => (await db.get('reglages', 'kit'))?.valeur || null;
// Version réellement appliquée SUR CET APPAREIL (jamais synchronisée : chaque appareil applique le kit lui-même)
const versionAppliquee = async () => (await db.get('sync', 'kitApplique'))?.valeur || null;
const noterAppliquee = v => db.put('sync', { k: 'kitApplique', valeur: v }, { sync: false });
export async function quitter() { await db.del('reglages', 'kit'); await db.del('sync', 'kitApplique', { sync: false }); }

// Seule porte d'entrée pour installer un kit sur l'appareil : appliquer + mémoriser + noter la version
export async function installer(kit, brute, version, choix) {
  const r = await appliquerKit(kit, choix);
  await memoriser(brute, version, choix);
  await noterAppliquee(version);
  return r;
}

// Secteurs du kit qui contiennent au moins un de ces départements (un chef de secteur peut
// récupérer des départements d'un autre secteur, ex. 16 et 17 du Sud-Ouest)
export const secteursPour = (kit, deps) => Object.entries(kit.secteurs)
  .filter(([, s]) => s.departements.some(d => deps.includes(d))).map(([nom]) => nom);

// Départements changés dans Réglages : on recharge les magasins correspondants depuis le kit
// (tes notes, RDV, tournées… restent ; rien n'est supprimé)
export async function changerDepartements(deps) {
  const a = await adhesion();
  if (!a) return null;
  const info = await infoKit();
  if (!info) throw new Error('Kit entreprise introuvable en ligne');
  const brute = new Uint8Array(a.cle);
  const kit = await telecharger(info, brute);
  const principal = a.secteurs?.[0];
  const trouves = secteursPour(kit, deps);
  const secteurs = trouves.includes(principal) ? [principal, ...trouves.filter(n => n !== principal)] : trouves;   // ton secteur reste en tête
  const connus = new Set(secteurs.flatMap(n => kit.secteurs[n].departements));
  const manquants = deps.filter(d => !connus.has(d));
  if (!secteurs.length) return { magasins: 0, manquants };
  const r = await installer(kit, brute, info.version, { secteurs, departements: deps.filter(d => connus.has(d)), demandes: deps });
  return { magasins: r.magasins, manquants };
}

// Les départements de Réglages font foi : s'ils diffèrent de ceux chargés depuis le kit, on recharge
// (rattrape aussi les départements saisis avant la v1.21.3, qui n'allaient chercher aucun magasin)
export const normaliserDeps = l => [...new Set((l || []).map(x => String(x).trim()).filter(Boolean).map(x => x.padStart(2, '0')))].sort();
export async function alignerDepartements() {
  const a = await adhesion();
  const deps = normaliserDeps((await getSettings()).departements);
  if (!a || !deps.length || deps.join() === normaliserDeps(a.demandes || a.departements).join()) return null;   // demandes : y compris ceux absents du kit
  return changerDepartements(deps);
}

// Vérifie s'il existe une version plus récente et l'applique (appelé après chaque synchronisation)
export async function mettreAJour({ forcer = false } = {}) {
  const a = await adhesion();
  if (!a) return null;
  const info = await infoKit();
  if (!info || (!forcer && info.version === await versionAppliquee())) return null;
  const brute = new Uint8Array(a.cle);
  let kit;
  try { kit = await telecharger(info, brute); }
  catch { return { erreur: 'Le code entreprise a changé : demande le nouveau code et rejoins à nouveau l\'équipe (Compte et synchronisation).' }; }
  await installer(kit, brute, info.version, { secteurs: a.secteurs, departements: a.departements, ...(a.demandes ? { demandes: a.demandes } : {}) });
  return { version: info.version, nom: kit.nom };
}

// ── Publication (administrateur) ─────────────────────────────────────────────
// Reprend la clé du kit actuel si le code est le même ; sinon (nouveau code) crée une nouvelle clé :
// les anciens codes ne marchent plus, chacun devra saisir le nouveau.
export async function publierKit(kit, code, { nouveauCode = false } = {}) {
  code = code.trim();
  if (code.length < 8) throw new Error('Code entreprise trop court (8 caractères minimum)');
  const info = await infoKit();
  let brute = info && !nouveauCode ? await ouvrirCle(info, code) : null;
  if (info && !brute && !nouveauCode) { const e = new Error('Ce code ne correspond pas au code actuel du kit'); e.codeDifferent = true; throw e; }
  if (!brute) brute = C.nouvelleCleDonnees();
  const version = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const chiffre = C.b64(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesDe(brute), enc.encode(JSON.stringify({ ...kit, version }))));
  const morceaux = [];
  for (let i = 0; i < chiffre.length; i += TAILLE) morceaux.push(chiffre.slice(i, i + TAILLE));
  // 1. les morceaux de la nouvelle version, 2. la fiche du kit qui pointe dessus, 3. ménage de l'ancienne version
  for (const [n, data] of morceaux.entries()) {
    await nuage.appelRest('/rest/v1/cap_kit_morceaux', { methode: 'POST', corps: { kit: ID, version, n, data }, entetes: { Prefer: 'resolution=merge-duplicates,return=minimal' } });
  }
  const emb = info && !nouveauCode ? { sel: info.sel, iv: info.iv_cle, cle: info.cle } : await C.emballer(brute, code);
  await nuage.appelRest('/rest/v1/cap_kit', { methode: 'POST', entetes: { Prefer: 'resolution=merge-duplicates,return=minimal' },
    corps: { id: ID, version, sel: emb.sel, iv_cle: emb.iv, cle: emb.cle, iv: C.b64(iv), nb: morceaux.length } });
  if (info) await nuage.appelRest(`/rest/v1/cap_kit_morceaux?kit=eq.${ID}&version=neq.${version}`, { methode: 'DELETE' }).catch(() => {});
  return { version, brute, taille: chiffre.length, morceaux: morceaux.length };
}

// Liste des secteurs d'un kit (pour l'écran de choix)
export const secteursDuKit = kit => Object.entries(kit.secteurs).map(([nom, s]) => ({ nom, departements: s.departements, magasins: s.feuilles.Magasins.length }));
