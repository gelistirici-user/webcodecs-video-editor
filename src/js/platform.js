// Electron / tarayıcı soyutlaması
import { fileKind } from './utils.js';

export const native = window.native || null;
export const isElectron = !!native;

// Yerel dosya adresi: yerel HTTP medya sunucusu (yoksa media:// yedeği)
const MI = native?.mediaInfo || null;
export const pathToUrl = (p, i = 0) => (MI ? `http://127.0.0.1:${MI.ports[i % MI.ports.length]}/m/${MI.token}/${encodeURIComponent(p)}` : 'media://file/' + encodeURIComponent(p));
// Aynı adresi başka bir porta yönlendir (oynatıcı öğeleri bağlantı sınırını paylaşmasın)
export function spreadUrl(url, i) {
  if (MI && url.startsWith('http://127.0.0.1:')) return url.replace(/^http:\/\/127\.0\.0\.1:\d+\//, `http://127.0.0.1:${MI.ports[i % MI.ports.length]}/`);
  if (url.startsWith('media://file/')) return url.replace('media://file/', `media://p${i}/`);
  return url;
}
// Kayıtlı/yedeklenmiş projelerde adresleri bu oturumun sunucusuna göre yeniden kur
export function refreshMediaUrls(project) {
  for (const m of project.media || []) {
    if (m.path) m.url = pathToUrl(m.path);
    if (m.proxy?.path) m.proxy.url = pathToUrl(m.proxy.path);
  }
}
const baseName = (p) => p.split(/[\\/]/).pop();

function pickBrowserFiles(accept, multiple = true) {
  return new Promise((resolve) => {
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = accept;
    inp.multiple = multiple;
    inp.onchange = () => resolve([...inp.files]);
    inp.click();
  });
}

function describeFile(file) {
  const kind = fileKind(file.name);
  if (!kind) return null;
  if (isElectron) {
    const p = native.pathForFile(file);
    if (p) return { name: file.name, path: p, url: pathToUrl(p), kind };
  }
  return { name: file.name, path: null, url: URL.createObjectURL(file), kind, file };
}

export async function pickMedia() {
  if (isElectron) {
    const paths = await native.openMedia();
    return paths.map((p) => ({ name: baseName(p), path: p, url: pathToUrl(p), kind: fileKind(p) })).filter((x) => x.kind);
  }
  const files = await pickBrowserFiles('video/*,audio/*,image/*');
  return files.map(describeFile).filter(Boolean);
}

export async function pickSingleMedia() {
  if (isElectron) {
    const paths = await native.openMedia();
    if (!paths[0]) return null;
    return { name: baseName(paths[0]), path: paths[0], url: pathToUrl(paths[0]), kind: fileKind(paths[0]) };
  }
  const [f] = await pickBrowserFiles('video/*,audio/*,image/*', false);
  return f ? describeFile(f) : null;
}

export const filesFromDrop = (fileList) => [...fileList].map(describeFile).filter(Boolean);

function serialize(project) {
  const clone = JSON.parse(JSON.stringify(project));
  clone.media.forEach((m) => { if (m.url && m.url.startsWith('blob:')) m.url = null; });
  return JSON.stringify(clone, null, 1);
}

export async function saveProject(project, filePath, saveAs = false) {
  const text = serialize(project);
  if (isElectron) {
    let p = filePath;
    if (!p || saveAs) p = await native.saveProjectDialog((project.name || 'Proje') + '.kurgu');
    if (!p) return null;
    await native.writeText(p, text);
    return p;
  }
  const blob = new Blob([text], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = (project.name || 'Proje') + '.kurgu';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  return 'browser';
}

export async function openProjectFile(path = null) {
  if (isElectron) {
    const p = path || (await native.openProject());
    if (!p) return null;
    const project = JSON.parse(await native.readText(p));
    for (const m of project.media) {
      m.offline = !(m.path && (await native.exists(m.path)));
      if (m.path) m.url = pathToUrl(m.path);
      if (m.proxy?.path) m.proxy.url = pathToUrl(m.proxy.path);
    }
    return { project, path: p };
  }
  const [f] = await pickBrowserFiles('.kurgu,application/json', false);
  if (!f) return null;
  const project = JSON.parse(await f.text());
  project.media.forEach((m) => { m.offline = true; });
  return { project, path: null };
}

export const projectNameFromPath = (p) => baseName(p).replace(/\.kurgu$/i, '');
