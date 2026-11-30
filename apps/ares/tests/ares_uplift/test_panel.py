import json
import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
HTML = (ROOT / "templates" / "panel.html").read_text(encoding="utf-8")
BLOCK = HTML[HTML.index("/* ---------- uplift (admin"):HTML.index("/* ---------- end uplift ---------- */")]
EN = HTML[HTML.index("    en: {"):HTML.index("    ru: {")]
RU = HTML[HTML.index("    ru: {"):]

HARNESS = r"""
class El {
  constructor(id){ this.id=id; this.children=[]; this._text=''; this.className=''; this.style={}; this.disabled=false; this.handlers={}; this.colSpan=1; }
  set textContent(v){ this._text=String(v); this.children=[]; }
  get textContent(){ return this._text + this.children.map(c=>c.textContent).join('|'); }
  appendChild(c){ this.children.push(c); return c; }
  addEventListener(ev, fn){ this.handlers[ev]=fn; }
}
const ids=['upBadge','upLockNote','upLeadsText','upBarFill','upErr','upRows','upGates','upMissing','upRefresh','upEvaluate','upEnable','upDisable','upMsg','upGateN','upFigs'];
globalThis.I18N={en:new Proxy({},{get:()=>'x'})};   // every key 'exists': labels resolve through t() (identity here)
const els={}; ids.forEach(i=>els[i]=new El(i));
const $=id=>els[id];
const t=(k)=>k;
const lang='en';
const calls=[]; let queue=[]; let confirms=[]; let confirmAnswer=true;
const authFetch=async(url,opts)=>{ calls.push({url,method:(opts&&opts.method)||'GET',body:opts&&opts.body}); const r=queue.shift(); return {ok:r.ok,status:r.status,json:async()=>r.data}; };
const confirm=(q)=>{ confirms.push(q); return confirmAnswer; };
const document={createElement:(tag)=>new El(tag)};
const mod=new Function('$','t','lang','authFetch','confirm','document', BLOCK + '\n return {loadUplift, renderUplift, UP};')($,t,lang,authFetch,confirm,document);
const base={ok:true,status:'OFF',locked:true,unique_leads:12,leads_required:500,decisions:30,outcomes:4,attributed_outcomes:0,eligible_samples:0,
  control_samples:0,treatment_samples:0,control_status:'CONTROL_UNAVAILABLE',response_boundary_coverage_pct:50,attribution_coverage_pct:null,
  attribution_status:'NOT READY',data_quality:'INSUFFICIENT_DATA',policy:'uplift-policy.v1',estimator:'estimator.v1',last_stored_evaluation:null,
  evaluated_at:'2026-10-02T12:00:00+00:00',kill_switch:false,influence_possible:false,influence_reason:'kill_switch_off',shadow:{flag:false,records:null,table_ready:false},
  activation_storage:'not_migrated',gates:[{name:'unique_leads',passed:false,detail:'12 / 500 unique leads'},{name:'policy_locked',passed:true,detail:'locked'}],
  missing_gates:['unique_leads'],enable_button_enabled:false,disable_button_enabled:false,confirm_phrase:'ENABLE UPLIFT'};
const out={}; const tick=()=>new Promise(r=>setTimeout(r,20));
(async()=>{
  queue=[{ok:true,status:200,data:base}]; await mod.loadUplift();
  out.off={badge:$('upBadge').textContent,cls:$('upBadge').className,lock:$('upLockNote').textContent,leads:$('upLeadsText').textContent,bar:$('upBarFill').style.width,
    enableDisabled:$('upEnable').disabled,disableDisabled:$('upDisable').disabled,missing:$('upMissing').textContent,rows:$('upRows').children.length,gates:$('upGates').children.length};
  await $('upEnable').handlers.click(); out.offClickCalls=calls.length-1; out.offConfirms=confirms.length;
  const ready={...base,status:'READY',locked:false,unique_leads:500,gates:[{name:'unique_leads',passed:true,detail:'500 / 500'}],missing_gates:[],enable_button_enabled:true,activation_storage:'ready',data_quality:'OBSERVATIONAL'};
  queue=[{ok:true,status:200,data:ready}]; await mod.loadUplift();
  out.ready={badge:$('upBadge').textContent,lock:$('upLockNote').textContent,enableDisabled:$('upEnable').disabled,missing:$('upMissing').textContent,bar:$('upBarFill').style.width};
  confirmAnswer=false; const n0=calls.length; await $('upEnable').handlers.click(); out.cancelPosts=calls.length-n0; out.confirmText=confirms[confirms.length-1];
  confirmAnswer=true; queue=[{ok:true,status:200,data:{ok:true}},{ok:true,status:200,data:{...ready,status:'ACTIVE',enable_button_enabled:false,disable_button_enabled:true}}];
  await $('upEnable').handlers.click(); await tick();
  const post=calls.filter(c=>c.url==='/api/uplift/enable'); out.enablePost={n:post.length,method:post[0]&&post[0].method,body:post[0]&&post[0].body};
  out.active={badge:$('upBadge').textContent,enableDisabled:$('upEnable').disabled,disableDisabled:$('upDisable').disabled,msg:$('upMsg').textContent};
  queue=[{ok:true,status:200,data:ready}]; await mod.loadUplift();
  queue=[{ok:false,status:409,data:{detail:{ok:false,error:'activation_blocked',missing_gates:['unique_leads','action_variation']}}},{ok:true,status:200,data:ready}];
  await $('upEnable').handlers.click(); await tick(); out.blockedMsg=$('upMsg').textContent;
  queue=[{ok:true,status:200,data:{...ready,status:'ACTIVE',enable_button_enabled:false,disable_button_enabled:true}}]; await mod.loadUplift();
  confirmAnswer=false; const n1=calls.length; await $('upDisable').handlers.click(); out.disableCancelPosts=calls.length-n1; out.disableConfirmText=confirms[confirms.length-1];
  confirmAnswer=true; queue=[{ok:true,status:200,data:{ok:true}},{ok:true,status:200,data:{...ready}}]; await $('upDisable').handlers.click(); await tick();
  out.disablePost=calls.filter(c=>c.url==='/api/uplift/disable').length; out.disabledMsg=$('upMsg').textContent;
  queue=[{ok:false,status:503,data:null}]; await mod.loadUplift(); out.err=$('upErr').textContent; out.errEnable=$('upEnable').disabled;
  console.log(JSON.stringify(out));
})();
"""


class UpliftPageStaticTests(unittest.TestCase):
    def test_nav_view_and_hooks(self):
        for needle in ('data-view="uplift"', 'id="view-uplift"', "uplift: ['nav.intelligence', 'nav.uplift']", "if (name === 'uplift') upShow();",
                       'id="upEnable" disabled', 'id="upDisable" disabled', "/api/uplift/status", "/api/uplift/enable", "/api/uplift/disable", "renderUplift();"):
            self.assertIn(needle, HTML, needle)
        self.assertEqual(HTML.count('data-view="uplift"'), 1)
        self.assertNotIn("innerHTML", BLOCK)                                          # values only via textContent
        self.assertIn("authFetch(", BLOCK)                                             # the panel's own authenticated fetch
        self.assertIn("confirm(", BLOCK)
        self.assertNotIn("ARES_UPLIFT_ENABLED=", BLOCK)                                # the page cannot set the kill switch

    def test_i18n_keys_in_both_languages(self):
        en_keys = set(re.findall(r'"(up\.[a-z0-9_.]+|nav\.uplift)"', EN))
        self.assertGreater(len(en_keys), 40)
        for k in en_keys:
            self.assertIn(f'"{k}"', RU, k)
        used = set(re.findall(r"t\('((?:up\.)[a-z0-9_.]+)'\)", BLOCK)) | set(re.findall(r'data-i18n="((?:up\.|nav\.uplift)[a-z0-9_.]*)"', HTML))
        self.assertTrue(used <= en_keys, used - en_keys)
        for r in (r"ENABLE UPLIFT\?", r"500\+ unique leads confirmed", r"All safety gates passed"):
            self.assertRegex(EN, r)

    def test_existing_pages_are_still_present(self):
        for v in ("overview", "clients", "decision", "outcomes", "ai", "system", "programs"):
            self.assertIn(f'data-view="{v}"', HTML)
            self.assertIn(f'id="view-{v}"', HTML)


@unittest.skipUnless(shutil.which("node"), "node not available")
class UpliftPageBehaviourTests(unittest.TestCase):
    """Runs the REAL uplift JS block from panel.html in node against a fake DOM (not a browser: no layout / CSS)."""
    @classmethod
    def setUpClass(cls):
        with tempfile.TemporaryDirectory() as d:
            f = Path(d) / "h.js"
            f.write_text("const BLOCK = " + json.dumps(BLOCK) + ";\n" + HARNESS, encoding="utf-8")
            r = subprocess.run(["node", str(f)], capture_output=True, text=True, timeout=60)
        if r.returncode != 0:
            raise RuntimeError(r.stderr[:2000])
        cls.out = json.loads(r.stdout.strip().splitlines()[-1])

    def test_below_500_everything_is_locked(self):
        o = self.out["off"]
        self.assertEqual((o["badge"], o["lock"], o["leads"], o["bar"]), ("up.st.off", "up.locked", "12 / 500", "2%"))   # plain-language state, no raw code
        self.assertTrue(o["enableDisabled"])
        self.assertTrue(o["disableDisabled"])
        self.assertIn("up.missing", o["missing"])
        self.assertIn("— up.g.unique_leads", o["missing"])                                        # gate shown by its human label
        self.assertGreaterEqual(o["rows"], 10)
        self.assertEqual(o["gates"], 2)
        self.assertEqual((self.out["offClickCalls"], self.out["offConfirms"]), (0, 0))            # a disabled state never posts / asks

    def test_ready_enables_the_button_but_nothing_happens_without_confirmation(self):
        r = self.out["ready"]
        self.assertEqual((r["badge"], r["lock"], r["enableDisabled"], r["missing"], r["bar"]), ("up.st.ready", "up.unlocked", False, "", "100%"))
        self.assertEqual(self.out["cancelPosts"], 0)                                              # Cancel -> no request
        text = self.out["confirmText"]
        self.assertEqual(text, "up.confirm.enable")

    def test_confirmed_enable_posts_the_exact_phrase_once_then_active_ui(self):
        p = self.out["enablePost"]
        self.assertEqual((p["n"], p["method"], json.loads(p["body"])), (1, "POST", {"confirm": "ENABLE UPLIFT"}))
        a = self.out["active"]
        self.assertEqual((a["badge"], a["enableDisabled"], a["disableDisabled"], a["msg"]), ("up.st.active", True, False, "up.done.enabled"))

    def test_blocked_response_lists_missing_gates(self):
        self.assertEqual(self.out["blockedMsg"], "up.blocked: up.g.unique_leads, up.g.action_variation")

    def test_disable_needs_confirmation_and_posts_once(self):
        self.assertEqual(self.out["disableCancelPosts"], 0)
        self.assertEqual(self.out["disableConfirmText"], "up.confirm.disable")
        self.assertEqual((self.out["disablePost"], self.out["disabledMsg"]), (1, "up.done.disabled"))

    def test_server_error_degrades_to_locked_buttons(self):
        self.assertIn("up.err.generic", self.out["err"])
        self.assertTrue(self.out["errEnable"])


if __name__ == "__main__":
    unittest.main()
