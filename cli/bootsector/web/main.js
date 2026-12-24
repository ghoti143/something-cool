/* The boot sectors in the browser: v86 emulates a whole PC (processor, BIOS,
 * VGA card, floppy drive), and the 512 bytes shown are the disk in the drive. */
(function () {
  'use strict';
  const { $, save, params, here } = Shell;
  const DEMOS = [['islands', 'Islands'], ['fire', 'Fire'], ['tunnel', 'Tunnel'], ['plasma', 'Plasma']];
  const ABOUT = {
    islands: 'A flight over generated terrain.', fire: 'Letters read from the PC’s own font, set alight.',
    tunnel: 'A rotating tunnel, from tables worked out at start-up.', plasma: 'Sine waves bending sine waves.',
  };
  let name = '', original = null, disk = null, pc = null, boots = 0, timer = 0;
  const cells = [];

  // v86 starts a worker from a blob URL and revokes the URL on the next line.
  // WebKit may not have fetched it by then, and the PC would never get going,
  // so on this page a URL lives a little longer than it was asked to.
  const revoke = URL.revokeObjectURL.bind(URL);
  URL.revokeObjectURL = url => { setTimeout(revoke, 10000, url); };

  for (const [id, label] of DEMOS) {
    const b = document.createElement('button');
    b.textContent = label;
    b.dataset.id = id;
    b.onclick = () => choose(id);
    $('demos').append(b);
  }
  const hex2 = v => v.toString(16).padStart(2, '0');
  for (let i = 0; i < 512; i++) {
    const c = document.createElement('input');
    c.maxLength = 2;
    c.spellcheck = false;
    c.autocomplete = 'off';
    c.tabIndex = i ? -1 : 0;                      // arrows move between bytes
    c.setAttribute('aria-label', `Byte ${i}`);
    c.onfocus = () => c.select();
    c.onchange = () => {
      const v = parseInt(c.value, 16);
      if (/^[0-9a-f]{1,2}$/i.test(c.value.trim()) && v !== disk[i]) { disk[i] = v; boot(); }
      paint();
    };
    c.onkeydown = e => {
      const d = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -16, ArrowDown: 16 }[e.key];
      if (e.key === 'Enter') c.blur();
      if (d && cells[i + d]) { e.preventDefault(); cells[i + d].focus(); }
    };
    cells.push(c);
    $('hex').append(c);
  }

  function paint() {
    // Everything after the last non-zero byte before the signature is padding.
    let end = 510;
    while (end > 0 && !disk[end - 1]) end--;
    cells.forEach((c, i) => {
      c.value = hex2(disk[i]);
      c.className = disk[i] !== original[i] ? 'changed' : i >= 510 ? 'sig' : i >= end ? 'zero' : '';
    });
    const changed = disk.reduce((n, v, i) => n + (v !== original[i]), 0);
    $('undo').disabled = !changed;
    $('about').textContent = `${ABOUT[name]} ${end} bytes of program, ${510 - end} to spare, then the two that mark a disk as bootable.`
      + (changed ? ` You have changed ${changed}.` : '');
  }

  async function boot() {
    const mine = ++boots;
    clearTimeout(timer);
    const say = t => { $('status').textContent = t; };
    say('Starting the PC');
    if (pc) { const old = pc; pc = null; await old.destroy(); }
    if (mine !== boots) return;
    const vendor = new URL('vendor/v86/', here).href;
    const [text, canvas] = $('screen').children;
    text.textContent = '';
    canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height);
    pc = new V86({
      wasm_path: vendor + 'v86.wasm',
      bios: { url: vendor + 'seabios.bin' }, vga_bios: { url: vendor + 'vgabios.bin' },
      memory_size: 16 << 20, vga_memory_size: 2 << 20,
      // v86 reads whole floppies, so pad the sector out to 1.44 MB.
      fda: { buffer: (() => { const f = new Uint8Array(1474560); f.set(disk); return f.buffer; })() },
      boot_order: 0x321, autostart: true, disable_keyboard: true, disable_mouse: true, disable_speaker: true,
      screen_container: $('screen'),
    });
    let graphic = false;
    pc.add_listener('screen-set-size', size => {
      if (mine !== boots) return;
      graphic = size[2] > 0;
      if (graphic) { say('Running, with no operating system.'); document.documentElement.dataset.done = boots; }
    });
    timer = setTimeout(() => {
      if (mine === boots && !graphic) say('No picture yet. The PC may have hung: undo the last change, or reboot.');
    }, 8000);
  }

  async function choose(id) {
    const r = await fetch(`../docs/images/${id}.img`);
    if (!r.ok) { $('status').textContent = 'That disk image could not be loaded.'; return; }
    name = id;
    original = new Uint8Array(await r.arrayBuffer());
    disk = original.slice();
    for (const b of $('demos').children) b.setAttribute('aria-pressed', b.dataset.id === id);
    paint();
    boot();
  }

  $('reboot').onclick = boot;
  $('undo').onclick = () => { disk = original.slice(); paint(); boot(); };
  $('glitch').onclick = () => {
    let end = 510;
    while (end > 0 && !disk[end - 1]) end--;
    // Past the first few set-up instructions, so it usually still boots.
    const i = 24 + Math.floor(Math.random() * (end - 24));
    disk[i] ^= 1 << Math.floor(Math.random() * 8);
    paint();
    cells[i].focus({ preventScroll: true });
    boot();
  };
  $('save').onclick = () => save(name + '.img', disk);
  choose(DEMOS.some(d => d[0] === params.get('demo')) ? params.get('demo') : 'islands');
})();
