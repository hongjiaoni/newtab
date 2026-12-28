(function () {
  'use strict';
  const labels = {
    zh: ['收藏管理','搜索名称、网址或文件夹','全部网站','重复网址','首页','新建文件夹','文件夹名称','移动','删除','导出备份','从文件恢复','恢复上次操作前的收藏','全选匹配项','已选','没有匹配的网站','确认删除选中的网站？','将替换全部收藏并同步。网站 / 文件夹','本机会保留一份操作前的副本。','已保存到本机，联网后自动同步。','文件无效或超过限制（16 MB、1 万项）。','保存未完成，请检查同步状态后重新打开收藏管理。','目标位置','上一页','下一页','输入文件夹名称','按文件夹筛选'],
    en: ['Manage bookmarks','Search names, URLs or folders','All sites','Duplicate URLs','Home','New folder','Folder name','Move','Delete','Export backup','Restore file','Restore previous collection','Select all matches','Selected','No matching sites','Delete selected sites?','Replace all bookmarks and sync? Sites / folders','One previous copy is kept on this device.','Saved on this device. Sync runs when online.','Invalid file or over 16 MB or 10,000 items.','Could not save. Check sync and reopen the manager.','Destination','Previous page','Next page','Enter a folder name','Filter by folder'],
    fr: ['Gérer les favoris','Nom, URL ou dossier','Tous les sites','URL en double','Accueil','Nouveau dossier','Nom du dossier','Déplacer','Supprimer','Exporter','Restaurer un fichier','Restaurer la version précédente','Tout sélectionner','Sélection','Aucun résultat','Supprimer les sites sélectionnés ?','Remplacer et synchroniser les favoris ? Sites / dossiers','Une copie précédente reste sur cet appareil.','Enregistré ici. Synchronisation à la connexion.','Fichier invalide ou supérieur à 16 Mo ou 10 000 éléments.','Échec. Vérifiez la synchronisation et rouvrez les favoris.','Destination','Page précédente','Page suivante','Nommez le dossier','Filtrer par dossier'],
    es: ['Gestionar favoritos','Nombre, URL o carpeta','Todos los sitios','URL duplicadas','Inicio','Nueva carpeta','Nombre de carpeta','Mover','Eliminar','Exportar','Restaurar archivo','Restaurar la versión anterior','Seleccionar todo','Selección','Sin resultados','¿Eliminar los sitios seleccionados?','¿Reemplazar y sincronizar favoritos? Sitios / carpetas','Se conserva una copia anterior en este dispositivo.','Guardado aquí. Se sincronizará al conectar.','Archivo no válido o mayor de 16 MB o 10 000 elementos.','Error al guardar. Comprueba la sincronización y vuelve a abrir.','Destino','Página anterior','Página siguiente','Escribe un nombre','Filtrar por carpeta'],
    ja: ['ブックマーク管理','名前、URL、フォルダを検索','すべて','重複URL','ホーム','新規フォルダ','フォルダ名','移動','削除','バックアップ','ファイルから復元','前の状態に戻す','検索結果をすべて選択','選択中','該当なし','選択したサイトを削除しますか？','すべて置換して同期しますか？サイト / フォルダ','直前のコピーを端末に1件保持します。','端末に保存しました。オンラインで同期します。','無効なファイル、または16 MB・1万件を超えています。','保存できません。同期を確認して開き直してください。','移動先','前へ','次へ','フォルダ名を入力','フォルダで絞り込み'],
    ko: ['북마크 관리','이름, URL, 폴더 검색','전체 사이트','중복 URL','홈','새 폴더','폴더 이름','이동','삭제','백업 내보내기','파일 복원','이전 상태 복원','검색 결과 전체 선택','선택','검색 결과 없음','선택한 사이트를 삭제할까요?','모두 교체하고 동기화할까요? 사이트 / 폴더','이전 사본 한 개를 기기에 보관합니다.','기기에 저장됨. 온라인에서 동기화합니다.','잘못된 파일 또는 16 MB나 1만 개 초과.','저장 실패. 동기화를 확인하고 다시 여세요.','이동 위치','이전 페이지','다음 페이지','폴더 이름 입력','폴더로 필터링']
  };
  const el = name => document.getElementById('collection' + name);
  const dialog = el('Dialog');
  const selected = new Set();
  const pageSize = 40;
  let snapshot, index, results, page, busy = false;
  const t = n => (labels[i18n.currentLocale] || labels.en)[n];
  const message = text => { el('Message').textContent = text; };

  function translate() {
    for (const [name, key] of Object.entries({ Menu:0, Title:0, Move:7, Delete:8, Export:9, Import:10, Undo:11 })) {
      el(name).textContent = t(key);
    }
    el('Search').placeholder = t(1);
    el('Folder').placeholder = t(6);
    for (const [name, key] of Object.entries({ Search:1, Folder:6, Target:21, Prev:22, Next:23, Filter:25 })) {
      el(name).setAttribute('aria-label', t(key));
    }
    el('Close').setAttribute('aria-label', i18n.t('close'));
  }
  window.translateCollections = translate;
  translate();

  function counts() {
    el('Count').textContent = t(12) + ' (' + results.length + ')';
    el('Selected').textContent = t(13) + ' ' + selected.size;
    el('All').disabled = !results.length;
    el('All').checked = !!results.length && selected.size === results.length;
    el('All').indeterminate = selected.size > 0 && selected.size < results.length;
    el('Delete').disabled = el('Move').disabled = !selected.size;
  }

  function showPage() {
    const list = el('Rows');
    const fragment = document.createDocumentFragment();
    for (const {site, folder} of results.slice(page * pageSize, (page + 1) * pageSize)) {
      const row = document.createElement('label');
      const check = document.createElement('input');
      check.type = 'checkbox';
      check.checked = selected.has(site.id);
      check.onchange = () => {
        if (check.checked) selected.add(site.id);
        else selected.delete(site.id);
        counts();
      };
      const info = document.createElement('span');
      const url = document.createElement('small');
      info.textContent = site.name;
      url.textContent = site.url;
      info.append(url);
      const location = document.createElement('small');
      location.textContent = folder?.name || t(4);
      row.append(check, info, location);
      row.title = [site.name, site.url, location.textContent].join('\n');
      fragment.append(row);
    }
    list.replaceChildren(results.length ? fragment : t(14));
    list.scrollTop = 0;
    const pages = Math.ceil(results.length / pageSize);
    el('Page').textContent = (pages ? page + 1 : 0) + ' / ' + pages;
    el('Prev').disabled = !page;
    el('Next').disabled = page + 1 >= pages;
    counts();
  }

  function filter() {
    selected.clear();
    const text = el('Search').value.trim().toLowerCase();
    const group = el('Filter').value;
    results = index.rows.filter(row => (!text || row.search.includes(text)) &&
      (!group || (group === 'duplicates' ? row.duplicate : (row.folder?.id || 'root') === group)));
    page = 0;
    showPage();
  }

  function refresh() {
    snapshot = window.collectionSnapshot();
    if (!snapshot) return dialog.close();
    index = Collections.index(snapshot);
    el('Search').value = el('Folder').value = '';
    el('Folder').hidden = true;
    el('Filter').replaceChildren(new Option(t(2), ''), new Option(t(3), 'duplicates'), new Option(t(4), 'root'));
    el('Target').replaceChildren(new Option(t(4), 'root'), new Option(t(5), 'new'));
    for (const folder of index.folders) {
      el('Filter').add(new Option(folder.name, folder.id));
      el('Target').add(new Option(folder.name, folder.id));
    }
    filter();
    el('Undo').hidden = true;
    const current = snapshot;
    window.HomeStore.read(current.uid).then(record => {
      if (current === snapshot) el('Undo').hidden = !record.collectionBackup;
    }).catch(() => message(t(20)));
  }

  el('Menu').onclick = () => {
    window.closeAllWindowsExcept(dialog);
    if (!window.authState?.isLoggedIn) return window.requireLoginForPersistentChange();
    if (!window.authState.homeReady) return window.showNotification(i18n.t('syncLoadFailed'), 'warning');
    translate();
    refresh();
    message(t(17));
    dialog.showModal();
  };
  dialog.addEventListener('contextmenu', e => e.stopPropagation());
  el('Close').onclick = () => dialog.close();
  dialog.addEventListener('close', () => {
    snapshot = index = results = null;
    selected.clear();
    el('Rows').replaceChildren();
    el('Filter').replaceChildren();
    el('Target').replaceChildren();
    el('Search').value = el('Folder').value = '';
  });
  el('All').onchange = () => {
    selected.clear();
    if (el('All').checked) for (const row of results) selected.add(row.site.id);
    showPage();
  };
  el('Search').oninput = el('Filter').onchange = filter;
  el('Prev').onclick = () => { page--; showPage(); };
  el('Next').onclick = () => { page++; showPage(); };
  el('Target').onchange = () => {
    el('Folder').hidden = el('Target').value !== 'new';
    if (!el('Folder').hidden) el('Folder').focus();
  };

  async function commit(next) {
    if (busy || !snapshot) return;
    const previous = snapshot;
    busy = dialog.inert = true;
    try {
      const saved = await window.saveCollection(previous, next);
      if (previous !== snapshot) return;
      if (!saved) return message(t(20));
      refresh();
      message(t(18));
    } catch {
      message(t(20));
    } finally {
      busy = dialog.inert = false;
    }
  }

  el('Move').onclick = () => {
    const target = el('Target').value;
    const name = target === 'new' ? el('Folder').value.trim() : '';
    if (target === 'new' && !name) return message(t(24));
    commit(Collections.change(snapshot, selected, name ? generateUuid() : target, name));
  };
  el('Delete').onclick = () => {
    if (window.confirm(t(15) + ' (' + selected.size + ')\n' + t(17))) {
      commit(Collections.change(snapshot, selected, null));
    }
  };
  el('Export').onclick = () => {
    try {
      const latest = window.collectionSnapshot();
      if (!latest || latest.uid !== snapshot.uid || latest.contentId !== snapshot.contentId) return message(t(20));
      const data = Collections.backup(snapshot);
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob([data], {type:'application/json'}));
      link.download = 'NewTab-' + new Date().toISOString().slice(0, 10) + '.json';
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 30000);
    } catch { message(t(19)); }
  };

  function restore(previous, next) {
    if (!next || snapshot !== previous || !dialog.open) return;
    const folders = next.sites.filter(s => s.type === 'folder').length;
    const summary = (next.sites.length - folders) + ' / ' + folders;
    if (window.confirm(t(16) + ' ' + summary + '\n' + t(17))) commit(next);
  }
  el('Import').onclick = () => el('File').click();
  el('File').onchange = async () => {
    const file = el('File').files[0];
    el('File').value = '';
    if (!file) return;
    const previous = snapshot;
    try { restore(previous, await Collections.read(file)); }
    catch { if (previous === snapshot) message(t(19)); }
  };
  el('Undo').onclick = async () => {
    const previous = snapshot;
    try { restore(previous, (await window.HomeStore.read(previous.uid)).collectionBackup); }
    catch { message(t(20)); }
  };
})();
