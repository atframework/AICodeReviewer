/* The dashboard loads this file before running its inline client script. */
(() => {
  const defaultLanguage = "en";
  const storageKey = "aicr_dashboard_language";
  const languages = new Map([
    ["en", "English"],
    ["zh-CN", "简体中文"],
    ["zh-TW", "繁體中文"],
    ["ja", "日本語"],
    ["ko", "한국어"],
    ["es", "Español"],
    ["fr", "Français"],
    ["de", "Deutsch"],
    ["pt-BR", "Português (Brasil)"],
  ]);

  function browserLanguage(preferences) {
    for (const preference of preferences) {
      let tag;
      try {
        tag = new Intl.Locale(preference);
      } catch {
        continue;
      }
      if (tag.language === "zh") {
        const traditional = tag.script ? tag.script === "Hant" : ["TW", "HK", "MO"].includes(tag.region);
        return traditional ? "zh-TW" : "zh-CN";
      }
      if (tag.language === "pt") return "pt-BR";
      if (languages.has(tag.language)) return tag.language;
    }
    return defaultLanguage;
  }

  function readPreference() {
    try {
      const saved = localStorage.getItem(storageKey);
      return languages.has(saved) ? saved : "";
    } catch {
      return "";
    }
  }

  let preference = readPreference();
  let language = preference || browserLanguage(navigator.languages?.length ? navigator.languages : [navigator.language]);
  const positions = new Map([...languages.keys()].slice(1).map((code, index) => [code, index]));
  const messages = new Map(messageRows().trim().split("\n").map(row => {
    const [source, ...translations] = row.split("\t");
    return [source, translations];
  }));
  const dynamicLabels = new WeakMap();

  function text(source, values = {}) {
    const message = messages.get(source)?.[positions.get(language)] || source;
    return message.replace(/\{(\w+)\}/gu, (placeholder, name) => Object.hasOwn(values, name) ? String(values[name]) : placeholder);
  }

  function localize(node, source) {
    if (!messages.has(source)) return;
    const label = document.createTextNode(text(source));
    node.replaceChildren(label);
    node.dataset.i18nDynamic = "";
    dynamicLabels.set(node, { label, source });
  }

  function bind(onChange) {
    const translations = [];
    for (const node of document.querySelectorAll("[data-i18n]")) {
      const source = node.textContent;
      translations.push(() => { node.textContent = text(source); });
    }
    for (const attr of ["aria-label", "placeholder"]) {
      for (const node of document.querySelectorAll(`[data-i18n-${attr}]`)) {
        const source = node.getAttribute(attr);
        translations.push(() => { node.setAttribute(attr, text(source)); });
      }
    }

    const selectors = [...document.querySelectorAll("[data-dashboard-language]")];
    for (const select of selectors) {
      select.append(new Option("", ""));
      for (const [code, name] of languages) {
        const option = new Option(name, code);
        option.lang = code;
        select.append(option);
      }
      select.addEventListener("change", () => {
        preference = select.value;
        try {
          if (preference) localStorage.setItem(storageKey, preference);
          else localStorage.removeItem(storageKey);
        } catch { /* The selection still applies when browser storage is unavailable. */ }
        update();
        onChange();
      });
    }

    function update() {
      language = preference || browserLanguage(navigator.languages?.length ? navigator.languages : [navigator.language]);
      document.documentElement.lang = language;
      for (const translate of translations) translate();
      for (const node of document.querySelectorAll("[data-i18n-dynamic]")) {
        const entry = dynamicLabels.get(node);
        if (entry?.label.parentNode === node) entry.label.data = text(entry.source);
      }
      for (const select of selectors) {
        select.options[0].textContent = text("Browser language");
        select.value = preference;
      }
    }

    update();
    window.addEventListener("languagechange", () => {
      if (preference) return;
      update();
      onChange();
    });
  }

  window.aicrDashboardI18n = { bind, localize, text, get language() { return language; } };
})();

// Columns follow the language order above, excluding English (the lookup key).
// Each message stays on one line and uses tabs to separate translations.
function messageRows() {
  return `
AICodeReviewer Admin	AICodeReviewer 管理面板	AICodeReviewer 管理面板	AICodeReviewer 管理画面	AICodeReviewer 관리 콘솔	Administración de AICodeReviewer	Administration d’AICodeReviewer	AICodeReviewer-Verwaltung	Administração do AICodeReviewer
Language	语言	語言	言語	언어	Idioma	Langue	Sprache	Idioma
Browser language	跟随浏览器	跟隨瀏覽器	ブラウザーの言語	브라우저 언어	Idioma del navegador	Langue du navigateur	Browsersprache	Idioma do navegador
Username	用户名	使用者名稱	ユーザー名	사용자 이름	Usuario	Nom d’utilisateur	Benutzername	Nome de usuário
Password	密码	密碼	パスワード	비밀번호	Contraseña	Mot de passe	Passwort	Senha
Sign In	登录	登入	ログイン	로그인	Iniciar sesión	Se connecter	Anmelden	Entrar
Login failed	登录失败	登入失敗	ログインに失敗しました	로그인에 실패했습니다	Error al iniciar sesión	Échec de la connexion	Anmeldung fehlgeschlagen	Falha ao entrar
Network error	网络错误	網路錯誤	ネットワークエラー	네트워크 오류	Error de red	Erreur réseau	Netzwerkfehler	Erro de rede
Dashboard not configured	管理面板尚未配置	管理面板尚未設定	管理画面が設定されていません	관리 콘솔이 구성되지 않았습니다	Panel sin configurar	Tableau de bord non configuré	Dashboard nicht konfiguriert	Painel não configurado
The admin dashboard is not configured. Set AICR_ADMIN_USERNAME with AICR_ADMIN_PASSWORD or AICR_ADMIN_PASSWORD_HASH, then restart the server.	管理面板尚未配置。设置 AICR_ADMIN_USERNAME 及 AICR_ADMIN_PASSWORD 或 AICR_ADMIN_PASSWORD_HASH，然后重启服务。	管理面板尚未設定。設定 AICR_ADMIN_USERNAME 及 AICR_ADMIN_PASSWORD 或 AICR_ADMIN_PASSWORD_HASH，再重新啟動服務。	管理画面が設定されていません。AICR_ADMIN_USERNAME と AICR_ADMIN_PASSWORD または AICR_ADMIN_PASSWORD_HASH を設定し、サーバーを再起動してください。	관리 콘솔이 구성되지 않았습니다. AICR_ADMIN_USERNAME과 AICR_ADMIN_PASSWORD 또는 AICR_ADMIN_PASSWORD_HASH를 설정한 뒤 서버를 다시 시작하세요.	Configura AICR_ADMIN_USERNAME y AICR_ADMIN_PASSWORD o AICR_ADMIN_PASSWORD_HASH. Después, reinicia el servidor.	Définissez AICR_ADMIN_USERNAME et AICR_ADMIN_PASSWORD ou AICR_ADMIN_PASSWORD_HASH, puis redémarrez le serveur.	Setzen Sie AICR_ADMIN_USERNAME sowie AICR_ADMIN_PASSWORD oder AICR_ADMIN_PASSWORD_HASH und starten Sie den Server neu.	Defina AICR_ADMIN_USERNAME e AICR_ADMIN_PASSWORD ou AICR_ADMIN_PASSWORD_HASH. Em seguida, reinicie o servidor.
Refresh	刷新	重新整理	更新	새로 고침	Actualizar	Actualiser	Aktualisieren	Atualizar
Logout	退出登录	登出	ログアウト	로그아웃	Cerrar sesión	Se déconnecter	Abmelden	Sair
Overview	概览	總覽	概要	개요	Resumen	Vue d’ensemble	Übersicht	Visão geral
Live	实时评审	即時審查	実行中	실시간 검토	En curso	En cours	Laufende Prüfungen	Em andamento
Projects	项目	專案	プロジェクト	프로젝트	Proyectos	Projets	Projekte	Projetos
LLM Providers	LLM 供应商	LLM 供應商	LLM プロバイダー	LLM 제공업체	Proveedores de LLM	Fournisseurs de LLM	LLM-Anbieter	Provedores de LLM
Routing quality	选路质量	路由品質	ルーティング品質	라우팅 품질	Calidad del enrutamiento	Qualité du routage	Routing-Qualität	Qualidade do roteamento
Code search	代码搜索	程式碼搜尋	コード検索	코드 검색	Búsqueda de código	Recherche de code	Codesuche	Busca de código
Recent Runs	最近运行	最近執行	最近の実行	최근 실행	Ejecuciones recientes	Exécutions récentes	Letzte Durchläufe	Execuções recentes
Events	事件	事件	イベント	이벤트	Eventos	Événements	Ereignisse	Eventos
Queue	队列	佇列	キュー	대기열	Cola	File d’attente	Warteschlange	Fila
Config	配置	設定	設定	설정	Configuración	Configuration	Konfiguration	Configuração
Configuration sections	配置区块	設定區塊	設定セクション	설정 섹션	Secciones de configuración	Sections de configuration	Konfigurationsbereiche	Seções de configuração
Time	时间	時間	時刻	시간	Hora	Heure	Zeit	Hora
Today	今天	今天	今日	오늘	Hoy	Aujourd’hui	Heute	Hoje
This Week	本周	本週	今週	이번 주	Esta semana	Cette semaine	Diese Woche	Esta semana
This Month	本月	本月	今月	이번 달	Este mes	Ce mois-ci	Dieser Monat	Este mês
All Time	全部时间	所有時間	全期間	전체 기간	Todo el período	Toute la période	Gesamter Zeitraum	Todo o período
Last 24 hours	最近 24 小时	最近 24 小時	過去24時間	최근 24시간	Últimas 24 horas	Dernières 24 heures	Letzte 24 Stunden	Últimas 24 horas
Last 7 days	最近 7 天	最近 7 天	過去7日間	최근 7일	Últimos 7 días	7 derniers jours	Letzte 7 Tage	Últimos 7 dias
Last 30 days	最近 30 天	最近 30 天	過去30日間	최근 30일	Últimos 30 días	30 derniers jours	Letzte 30 Tage	Últimos 30 dias
This server process	当前服务进程	目前的服務程序	現在のサーバープロセス	현재 서버 프로세스	Este proceso del servidor	Ce processus serveur	Dieser Serverprozess	Este processo do servidor
Workspace	工作区	工作區	ワークスペース	작업 공간	Espacio de trabajo	Espace de travail	Arbeitsbereich	Espaço de trabalho
All workspaces	所有工作区	所有工作區	すべてのワークスペース	모든 작업 공간	Todos los espacios de trabajo	Tous les espaces de travail	Alle Arbeitsbereiche	Todos os espaços de trabalho
Window	时间范围	時間範圍	期間	기간	Período	Période	Zeitraum	Período
Measure	指标	指標	指標	측정 항목	Indicador	Indicateur	Messgröße	Indicador
Result	结果	結果	結果	결과	Resultado	Résultat	Ergebnis	Resultado
Revision	版本	修訂版本	リビジョン	리비전	Revisión	Révision	Revision	Revisão
Provider	供应商	供應商	プロバイダー	제공업체	Proveedor	Fournisseur	Anbieter	Provedor
Model	模型	模型	モデル	모델	Modelo	Modèle	Modell	Modelo
Status	状态	狀態	状態	상태	Estado	État	Status	Estado
Problems	问题	問題	問題	문제	Problemas	Problèmes	Probleme	Problemas
Tokens	Token 数	Token 數	トークン数	토큰 수	Tokens	Jetons	Token	Tokens
Duration	耗时	耗時	所要時間	소요 시간	Duración	Durée	Dauer	Duração
Recent Activity	最近活动	最近活動	最近のアクティビティ	최근 활동	Actividad reciente	Activité récente	Letzte Aktivitäten	Atividade recente
Project	项目	專案	プロジェクト	프로젝트	Proyecto	Projet	Projekt	Projeto
Reviews	评审	審查	レビュー	검토	Revisiones	Revues	Prüfungen	Revisões
Success	成功	成功	成功	성공	Correctas	Réussies	Erfolgreich	Bem-sucedidas
Failed	失败	失敗	失敗	실패	Fallidas	Échouées	Fehlgeschlagen	Com falha
Failures	失败	失敗	失敗	실패	Fallos	Échecs	Fehler	Falhas
Skipped	已跳过	已略過	スキップ	건너뜀	Omitidas	Ignorées	Übersprungen	Ignoradas
Issues	Issue 数	Issue 數	Issue 数	이슈 수	Incidencias	Tickets	Issues	Issues
Issues Created	已创建的 Issue	已建立的 Issue	作成した Issue	생성된 이슈	Incidencias creadas	Tickets créés	Erstellte Issues	Issues criadas
Files	文件	檔案	ファイル	파일	Archivos	Fichiers	Dateien	Arquivos
Files Changed	变更文件数	變更檔案數	変更ファイル数	변경된 파일 수	Archivos modificados	Fichiers modifiés	Geänderte Dateien	Arquivos alterados
Lines (+/-)	行数（+/-）	行數（+/-）	行数（+/-）	줄 수 (+/-)	Líneas (+/-)	Lignes (+/-)	Zeilen (+/-)	Linhas (+/-)
LLM Req	LLM 请求	LLM 請求	LLM リクエスト	LLM 요청	Solicitudes LLM	Requêtes LLM	LLM-Anfragen	Solicitações ao LLM
LLM Requests	LLM 请求	LLM 請求	LLM リクエスト	LLM 요청	Solicitudes al LLM	Requêtes LLM	LLM-Anfragen	Solicitações ao LLM
Cache Hit	缓存命中	快取命中	キャッシュヒット	캐시 적중	Aciertos de caché	Succès du cache	Cachetreffer	Acertos de cache
Cache Hit Rate	缓存命中率	快取命中率	キャッシュヒット率	캐시 적중률	Tasa de aciertos de caché	Taux de succès du cache	Cachetrefferquote	Taxa de acertos do cache
Cost	费用	費用	費用	비용	Coste	Coût	Kosten	Custo
Cost (USD)	费用（美元）	費用（美元）	費用（USD）	비용 (USD)	Coste (USD)	Coût (USD)	Kosten (USD)	Custo (USD)
Est. Cost	预估费用	預估費用	推定費用	예상 비용	Coste est.	Coût estimé	Geschätzte Kosten	Custo estimado
Estimated Cost	预估费用	預估費用	推定費用	예상 비용	Coste estimado	Coût estimé	Geschätzte Kosten	Custo estimado
Avg Dur	平均耗时	平均耗時	平均所要時間	평균 소요 시간	Duración media	Durée moyenne	Ø Dauer	Duração média
Avg Latency	平均延迟	平均延遲	平均レイテンシ	평균 지연 시간	Latencia media	Latence moyenne	Ø Latenz	Latência média
Requests	请求数	請求數	リクエスト数	요청 수	Solicitudes	Requêtes	Anfragen	Solicitações
Tokens In	输入 Token	輸入 Token	入力トークン	입력 토큰	Tokens de entrada	Jetons en entrée	Eingabetoken	Tokens de entrada
Tokens Out	输出 Token	輸出 Token	出力トークン	출력 토큰	Tokens de salida	Jetons en sortie	Ausgabetoken	Tokens de saída
Total Tokens	Token 总数	Token 總數	総トークン数	전체 토큰 수	Total de tokens	Total de jetons	Token gesamt	Total de tokens
Retries/Fails	重试／失败	重試／失敗	再試行／失敗	재시도/실패	Reintentos/fallos	Relances/échecs	Wiederholungen/Fehler	Tentativas/falhas
Problems Found	发现的问题	發現的問題	検出した問題	발견된 문제	Problemas detectados	Problèmes détectés	Erkannte Probleme	Problemas encontrados
Prev	上一页	上一頁	前へ	이전	Anterior	Précédent	Zurück	Anterior
Next	下一页	下一頁	次へ	다음	Siguiente	Suivant	Weiter	Próximo
ID	ID	ID	ID	ID	ID	ID	ID	ID
Trigger	触发器	觸發器	トリガー	트리거	Disparador	Déclencheur	Auslöser	Gatilho
Actions	操作	操作	操作	작업	Acciones	Actions	Aktionen	Ações
Loading...	正在加载…	正在載入…	読み込み中…	불러오는 중…	Cargando…	Chargement…	Wird geladen…	Carregando…
Unavailable	暂无数据	無可用資料	利用不可	사용 불가	No disponible	Indisponible	Nicht verfügbar	Indisponível
No data	暂无数据	沒有資料	データがありません	데이터가 없습니다	Sin datos	Aucune donnée	Keine Daten	Sem dados
Error loading data	加载数据失败	載入資料失敗	データを読み込めませんでした	데이터를 불러오지 못했습니다	Error al cargar los datos	Échec du chargement des données	Daten konnten nicht geladen werden	Erro ao carregar dados
Updated {time}	更新于 {time}	更新於 {time}	更新 {time}	{time} 업데이트	Actualizado a las {time}	Mis à jour à {time}	Aktualisiert um {time}	Atualizado às {time}
Error: {error}	错误：{error}	錯誤：{error}	エラー：{error}	오류: {error}	Error: {error}	Erreur : {error}	Fehler: {error}	Erro: {error}
Page {page}	第 {page} 页	第 {page} 頁	{page} ページ	{page}페이지	Página {page}	Page {page}	Seite {page}	Página {page}
Page {page} · {count} runs	第 {page} 页 · {count} 次运行	第 {page} 頁 · {count} 次執行	{page} ページ · {count} 件の実行	{page}페이지 · 실행 {count}건	Página {page} · {count} ejecuciones	Page {page} · {count} exécutions	Seite {page} · {count} Durchläufe	Página {page} · {count} execuções
Page {page} · {count} events	第 {page} 页 · {count} 个事件	第 {page} 頁 · {count} 個事件	{page} ページ · {count} 件のイベント	{page}페이지 · 이벤트 {count}건	Página {page} · {count} eventos	Page {page} · {count} événements	Seite {page} · {count} Ereignisse	Página {page} · {count} eventos
No runs	暂无运行记录	沒有執行記錄	実行履歴がありません	실행 기록이 없습니다	Sin ejecuciones	Aucune exécution	Keine Durchläufe	Sem execuções
No project data	暂无项目数据	沒有專案資料	プロジェクトデータがありません	프로젝트 데이터가 없습니다	Sin datos de proyectos	Aucune donnée de projet	Keine Projektdaten	Sem dados de projetos
inactive	未启用	未啟用	無効	비활성	inactivo	inactif	inaktiv	inativo
Failed to load the configuration editor.	无法加载配置编辑器。	無法載入設定編輯器。	設定エディターを読み込めませんでした。	설정 편집기를 불러오지 못했습니다.	No se pudo cargar el editor de configuración.	Impossible de charger l’éditeur de configuration.	Konfigurationseditor konnte nicht geladen werden.	Não foi possível carregar o editor de configuração.
Refresh routing	刷新选路统计	重新整理路由統計	ルーティング統計を更新	라우팅 통계 새로 고침	Actualizar el enrutamiento	Actualiser le routage	Routing aktualisieren	Atualizar roteamento
Loading routing statistics…	正在加载选路统计…	正在載入路由統計…	ルーティング統計を読み込み中…	라우팅 통계를 불러오는 중…	Cargando estadísticas de enrutamiento…	Chargement des statistiques de routage…	Routing-Statistiken werden geladen…	Carregando estatísticas de roteamento…
Routing statistics are unavailable.	无法读取选路统计。	無法讀取路由統計。	ルーティング統計を取得できません。	라우팅 통계를 가져올 수 없습니다.	Las estadísticas de enrutamiento no están disponibles.	Les statistiques de routage sont indisponibles.	Routing-Statistiken sind nicht verfügbar.	Estatísticas de roteamento indisponíveis.
No eligible routing decisions in this window.	这段时间没有符合评估条件的选路决策。	這段時間沒有符合評估條件的路由決策。	この期間に評価対象のルーティング判断はありません。	이 기간에 평가 대상인 라우팅 결정이 없습니다.	No hay decisiones de enrutamiento aptas para evaluación en este período.	Aucune décision de routage n’est admissible à l’évaluation sur cette période.	In diesem Zeitraum liegen keine auswertbaren Routing-Entscheidungen vor.	Não há decisões de roteamento aptas para avaliação neste período.
There are too few usable reference assessments for an estimate.	可用的参考评估样本不足，无法估算。	可用的參考評估樣本不足，無法估算。	推定に必要な参照評価が不足しています。	추정에 필요한 참조 평가가 부족합니다.	No hay suficientes evaluaciones de referencia para una estimación.	Trop peu d’évaluations de référence sont exploitables pour produire une estimation.	Zu wenige verwertbare Referenzbewertungen für eine Schätzung.	Há poucas avaliações de referência utilizáveis para gerar uma estimativa.
Estimates compare the initial route with the automated reference assessment.	估算基于初始选路与自动参考评估的对比。	估算根據初始路由與自動參考評估的比較。	初回のルートと自動参照評価を比較して推定します。	초기 경로와 자동 참조 평가를 비교하여 추정합니다.	La estimación compara la ruta inicial con la evaluación automatizada de referencia.	L’estimation compare le routage initial à l’évaluation de référence automatisée.	Die Schätzung vergleicht die ursprüngliche Route mit der automatisierten Referenzbewertung.	A estimativa compara a rota inicial com a avaliação automatizada de referência.
Strategy	策略	策略	戦略	전략	Estrategia	Stratégie	Strategie	Estratégia
Count	数量	數量	件数	수	Cantidad	Nombre	Anzahl	Quantidade
Task planning	任务规划	任務規劃	タスク計画	작업 계획	Planificación de tareas	Planification des tâches	Aufgabenplanung	Planejamento de tarefas
Review routing	评审选路	審查路由	レビュールーティング	검토 라우팅	Enrutamiento de revisiones	Routage des revues	Prüfungsrouting	Roteamento de revisões
Unrecorded	未记录	未記錄	記録なし	기록 없음	Sin registrar	Non enregistré	Nicht erfasst	Sem registro
Estimated misrouting	估算误派率	估計誤派率	誤ルーティング率の推定	라우팅 오류율 추정치	Tasa estimada de enrutamiento incorrecto	Taux estimé d’erreurs de routage	Geschätzte Fehlrouting-Quote	Taxa estimada de roteamento incorreto
95% uncertainty interval	95% 不确定区间	95% 不確定區間	95% 不確実性区間	95% 불확실성 구간	Intervalo de incertidumbre del 95 %	Intervalle d’incertitude à 95 %	95-%-Unsicherheitsintervall	Intervalo de incerteza de 95%
Eligible decisions	符合评估条件的决策	符合評估條件的決策	評価対象の判断	평가 대상 결정	Decisiones aptas	Décisions admissibles	Auswertbare Entscheidungen	Decisões aptas
Sampled decisions	已抽样的决策	已抽樣的決策	サンプリングした判断	표본으로 추출한 결정	Decisiones muestreadas	Décisions échantillonnées	Entscheidungen in der Stichprobe	Decisões amostradas
Decisive assessments	有明确结论的评估	有明確結論的評估	判定が確定した評価	결론이 명확한 평가	Evaluaciones concluyentes	Évaluations concluantes	Eindeutige Bewertungen	Avaliações conclusivas
Unknown sample outcomes	结果未知的样本	結果未知的樣本	結果不明のサンプル	결과를 알 수 없는 표본	Muestras con resultado desconocido	Échantillons au résultat inconnu	Stichproben mit unbekanntem Ergebnis	Amostras com resultado desconhecido
Sampled under-routing	样本中低估复杂度	樣本中低估複雜度	サンプル内の過小割り当て	표본 내 과소 배정	Complejidad subestimada en la muestra	Complexité sous-estimée dans l’échantillon	Unterschätzte Komplexität in der Stichprobe	Complexidade subestimada na amostra
Sampled over-routing	样本中高估复杂度	樣本中高估複雜度	サンプル内の過大割り当て	표본 내 과다 배정	Complejidad sobreestimada en la muestra	Complexité surestimée dans l’échantillon	Überschätzte Komplexität in der Stichprobe	Complexidade superestimada na amostra
Sampled simple assignments confirmed	样本中确认正确的简单选路	樣本中確認正確的簡單路由	サンプル内で確認済みの単純割り当て	표본에서 확인된 단순 배정	Asignaciones simples confirmadas en la muestra	Affectations simples confirmées dans l’échantillon	Bestätigte einfache Zuordnungen in der Stichprobe	Atribuições simples confirmadas na amostra
Sampled complex assignments confirmed	样本中确认正确的复杂选路	樣本中確認正確的複雜路由	サンプル内で確認済みの複雑割り当て	표본에서 확인된 복잡 배정	Asignaciones complejas confirmadas en la muestra	Affectations complexes confirmées dans l’échantillon	Bestätigte komplexe Zuordnungen in der Stichprobe	Atribuições complexas confirmadas na amostra
Simple-chain comparisons settled	已结束的简单链对照	已結束的簡單鏈對照	完了した単純チェーンの比較	처리가 끝난 단순 체인 비교	Comparaciones con la cadena simple finalizadas	Comparaisons avec la chaîne simple terminées	Abgeschlossene Vergleiche mit der einfachen Kette	Comparações com a cadeia simples concluídas
Complex-chain references settled	已结束的复杂链参考评估	已結束的複雜鏈參考評估	完了した複雑チェーンの参照評価	처리가 끝난 복잡 체인 참조 평가	Evaluaciones con la cadena compleja finalizadas	Évaluations de référence par la chaîne complexe terminées	Abgeschlossene Referenzen der komplexen Kette	Avaliações de referência da cadeia complexa concluídas
Simple-chain comparison cost	简单链对照费用	簡單鏈對照費用	単純チェーンの比較費用	단순 체인 비교 비용	Coste de comparar con la cadena simple	Coût des comparaisons avec la chaîne simple	Kosten der Vergleiche mit der einfachen Kette	Custo das comparações com a cadeia simples
Complex-chain reference cost	复杂链参考评估费用	複雜鏈參考評估費用	複雑チェーンの参照評価費用	복잡 체인 참조 평가 비용	Coste de la evaluación con la cadena compleja	Coût des évaluations par la chaîne complexe	Kosten der Referenzen der komplexen Kette	Custo das avaliações de referência da cadeia complexa
Simple-chain comparisons with pending or unknown cost	费用待定或未知的简单链对照	費用待定或未知的簡單鏈對照	費用未確定または不明の単純チェーン比較	비용이 미정이거나 알려지지 않은 단순 체인 비교	Comparaciones con la cadena simple con coste pendiente o desconocido	Comparaisons avec la chaîne simple au coût en attente ou inconnu	Vergleiche mit der einfachen Kette mit ausstehenden oder unbekannten Kosten	Comparações com a cadeia simples com custo pendente ou desconhecido
Complex-chain references with pending or unknown cost	费用待定或未知的复杂链参考评估	費用待定或未知的複雜鏈參考評估	費用未確定または不明の複雑チェーン参照評価	비용이 미정이거나 알려지지 않은 복잡 체인 참조 평가	Evaluaciones con la cadena compleja con coste pendiente o desconocido	Évaluations par la chaîne complexe au coût en attente ou inconnu	Referenzen der komplexen Kette mit ausstehenden oder unbekannten Kosten	Avaliações da cadeia complexa com custo pendente ou desconhecido
Refresh code search	刷新代码搜索统计	重新整理程式碼搜尋統計	コード検索統計を更新	코드 검색 통계 새로 고침	Actualizar la búsqueda de código	Actualiser la recherche de code	Codesuche aktualisieren	Atualizar busca de código
Loading code search statistics…	正在加载代码搜索统计…	正在載入程式碼搜尋統計…	コード検索統計を読み込み中…	코드 검색 통계를 불러오는 중…	Cargando estadísticas de búsqueda de código…	Chargement des statistiques de recherche de code…	Codesuchstatistiken werden geladen…	Carregando estatísticas de busca de código…
Code search statistics are unavailable.	无法读取代码搜索统计。	無法讀取程式碼搜尋統計。	コード検索統計を取得できません。	코드 검색 통계를 가져올 수 없습니다.	Las estadísticas de búsqueda de código no están disponibles.	Les statistiques de recherche de code sont indisponibles.	Codesuchstatistiken sind nicht verfügbar.	Estatísticas de busca de código indisponíveis.
No stored code search activity in this window.	这段时间没有已保存的代码搜索记录。	這段時間沒有已儲存的程式碼搜尋記錄。	この期間に保存されたコード検索はありません。	이 기간에 저장된 코드 검색 기록이 없습니다.	No hay actividad de búsqueda guardada en este período.	Aucune activité de recherche de code enregistrée sur cette période.	Keine gespeicherte Codesuchaktivität in diesem Zeitraum.	Nenhuma atividade de busca de código registrada neste período.
Recorded activity for the selected window. Last event: {time}.	所选时段的活动记录。最后一次活动：{time}。	所選時段的活動記錄。最後一次活動：{time}。	選択期間の記録。最新イベント：{time}。	선택한 기간의 활동 기록입니다. 마지막 이벤트: {time}.	Actividad registrada en el período seleccionado. Último evento: {time}.	Activité enregistrée sur la période sélectionnée. Dernier événement : {time}.	Aufgezeichnete Aktivität im gewählten Zeitraum. Letztes Ereignis: {time}.	Atividade registrada no período selecionado. Último evento: {time}.
Activity since this server process started. Cache occupancy uses the latest local inventory.	当前服务进程启动后的活动。缓存占用以最近一次本地盘点为准。	目前的服務程序啟動後的活動。快取使用量採用最近一次本機盤點。	このサーバープロセスの起動後の活動です。キャッシュ使用量は最新のローカル集計に基づきます。	현재 서버 프로세스 시작 이후의 활동입니다. 캐시 사용량은 최근 로컬 집계를 기준으로 합니다.	Actividad desde el inicio de este proceso. El tamaño de la caché se basa en el último inventario local.	Activité depuis le démarrage de ce processus. L’occupation du cache provient du dernier inventaire local.	Aktivität seit dem Start dieses Serverprozesses. Die Cache-Belegung stammt aus der letzten lokalen Bestandsaufnahme.	Atividade desde o início deste processo. A ocupação do cache usa o último inventário local.
Part of this window falls outside retention.	所选时段的一部分超出数据保留期。	所選時段的一部分超出資料保留期。	選択期間の一部が保持期間外です。	선택한 기간의 일부가 보존 기간을 벗어납니다.	Parte del período está fuera del plazo de retención.	Une partie de la période dépasse la durée de conservation.	Ein Teil des Zeitraums liegt außerhalb der Aufbewahrungsfrist.	Parte do período está fora do prazo de retenção.
Cache capacity is a partial total because the root limit was reached.	缓存根目录数达到上限，容量只统计了部分目录。	快取根目錄數已達上限，容量只統計部分目錄。	ルート数の上限に達したため、キャッシュ容量は一部のみです。	루트 수 제한에 도달하여 캐시 용량의 일부만 집계했습니다.	La capacidad es parcial porque se alcanzó el límite de raíces.	La capacité est partielle, car la limite de racines est atteinte.	Die Cache-Größe ist unvollständig, weil das Limit der Stammverzeichnisse erreicht wurde.	A capacidade é parcial porque o limite de diretórios raiz foi atingido.
The hourly inventory only includes the latest retained root samples.	每小时盘点只包含各缓存根目录最近保留的样本。	每小時盤點只包含各快取根目錄最近保留的樣本。	時間別集計には、保存されている各ルートの最新サンプルのみが含まれます。	시간별 집계에는 각 루트에서 보존된 최신 표본만 포함됩니다.	El inventario por hora incluye las últimas muestras conservadas de cada raíz.	L’inventaire horaire inclut les derniers échantillons conservés pour chaque racine.	Die stündliche Bestandsaufnahme enthält die letzten aufbewahrten Stichproben je Stammverzeichnis.	O inventário por hora inclui as amostras mais recentes retidas de cada diretório raiz.
Snapshot hit rate	快照缓存命中率	快取快照命中率	スナップショットヒット率	스냅샷 적중률	Tasa de aciertos de instantáneas	Taux de succès des instantanés	Snapshot-Trefferquote	Taxa de acertos de snapshots
Snapshot miss rate	快照缓存未命中率	快取快照未命中率	スナップショットミス率	스냅샷 미스율	Tasa de fallos de caché de instantáneas	Taux de défaut des instantanés	Snapshot-Fehlquote	Taxa de falhas de cache de snapshots
Incremental build coverage	增量构建覆盖率	增量建置涵蓋率	増分構築の割合	증분 구축 비율	Cobertura de indexación incremental	Couverture de l’indexation incrémentale	Abdeckung des inkrementellen Aufbaus	Cobertura da indexação incremental
Incremental build success rate	增量构建成功率	增量建置成功率	増分構築の成功率	증분 구축 성공률	Tasa de éxito de indexación incremental	Taux de réussite de l’indexation incrémentale	Erfolgsquote des inkrementellen Aufbaus	Taxa de sucesso da indexação incremental
Full builds after an incremental failure	增量失败后完成的全量构建	增量失敗後完成的完整建置	増分構築失敗後に完了した完全構築	증분 실패 후 완료한 전체 구축	Indexaciones completas tras un fallo incremental	Indexations complètes après un échec incrémental	Vollständige Aufbauten nach inkrementellem Fehler	Indexações completas após falha incremental
Snapshot lookup invalidation rate	快照查找时的异常失效检出率	快照查詢時的異常失效檢出率	快照検索時の異常検出率	스냅샷 조회 시 이상 감지율	Tasa de anomalías al consultar instantáneas	Taux d’anomalies à la recherche d’instantanés	Fehlererkennungsrate bei der Snapshot-Suche	Taxa de anomalias na consulta de snapshots
Snapshot lookup check coverage	快照查找校验覆盖率	快照查詢驗證涵蓋率	快照検索時の検証率	스냅샷 조회 검사 비율	Cobertura de verificación de instantáneas	Couverture des contrôles d’instantanés	Abdeckung der Prüfung bei der Snapshot-Suche	Cobertura de verificação de snapshots
Runtime index warnings	查询时的索引警告	查詢時的索引警告	検索時のインデックス警告	검색 중 인덱스 경고	Advertencias del índice en consultas	Avertissements d’index lors des recherches	Indexwarnungen bei Suchanfragen	Avisos de índice durante consultas
Quarantined snapshots	已隔离的快照	已隔離的快照	隔離済みスナップショット	격리된 스냅샷	Instantáneas en cuarentena	Instantanés mis en quarantaine	Quarantänisierte Snapshots	Snapshots em quarentena
Snapshot hits	快照缓存命中次数	快取快照命中次數	スナップショットヒット数	스냅샷 적중 횟수	Aciertos de instantáneas	Succès des instantanés	Snapshot-Treffer	Acertos de snapshots
Snapshot misses	快照缓存未命中次数	快取快照未命中次數	スナップショットミス数	스냅샷 미스 횟수	Fallos de caché de instantáneas	Défauts des instantanés	Snapshot-Fehlzugriffe	Falhas de cache de snapshots
Snapshot lookup errors	快照查找错误	快照查詢錯誤	スナップショット照会エラー	스냅샷 조회 오류	Errores al consultar instantáneas	Erreurs de recherche d’instantanés	Fehler bei der Snapshot-Suche	Erros na consulta de snapshots
Bypassed preparations	跳过的准备次数	略過的準備次數	省略した準備	건너뛴 준비	Preparaciones omitidas	Préparations ignorées	Übersprungene Vorbereitungen	Preparações ignoradas
Builds completed	索引构建成功	索引建置成功	索引構築の成功	인덱스 구축 성공	Índices creados	Indexations réussies	Erfolgreicher Indexaufbau	Índices criados
Builds failed	索引构建失败	索引建置失敗	索引構築の失敗	인덱스 구축 실패	Fallos al crear índices	Échecs d’indexation	Fehlgeschlagener Indexaufbau	Falhas na criação de índices
Query match rate	查询匹配率	查詢相符率	クエリの一致率	쿼리 일치율	Tasa de consultas con coincidencias	Taux de requêtes avec résultats	Trefferquote der Suchanfragen	Taxa de consultas com resultados
Queries with matches	有匹配的查询	有相符結果的查詢	一致結果のあるクエリ	일치 결과가 있는 쿼리	Consultas con coincidencias	Requêtes avec résultats	Suchanfragen mit Treffern	Consultas com resultados
Empty queries	无匹配的查询	無相符結果的查詢	結果のないクエリ	결과가 없는 쿼리	Consultas sin coincidencias	Requêtes sans résultats	Suchanfragen ohne Treffer	Consultas sem resultados
Query timeouts	查询超时	查詢逾時	クエリのタイムアウト	쿼리 시간 초과	Consultas que agotaron el tiempo	Requêtes hors délai	Zeitüberschreitungen bei Suchanfragen	Consultas com tempo esgotado
Query errors	查询错误	查詢錯誤	クエリエラー	쿼리 오류	Errores de consulta	Erreurs de requête	Suchanfragefehler	Erros de consulta
Cancelled queries	已取消的查询	已取消的查詢	取り消されたクエリ	취소된 쿼리	Consultas canceladas	Requêtes annulées	Abgebrochene Suchanfragen	Consultas canceladas
Unclassified query outcomes	未分类的查询结果	未分類的查詢結果	分類されていない検索結果	분류되지 않은 쿼리 결과	Resultados de consulta sin clasificar	Résultats de requêtes non classés	Nicht klassifizierte Suchanfrageergebnisse	Resultados de consulta sem classificação
Truncated queries	结果被截断的查询	結果遭截斷的查詢	出力が切り詰められたクエリ	결과가 잘린 쿼리	Consultas con salida truncada	Requêtes aux résultats tronqués	Suchanfragen mit gekürzter Ausgabe	Consultas com resultados truncados
Query latency p95 (bucket upper bound)	查询延迟 p95（分桶上界）	查詢延遲 p95（區間上限）	クエリ遅延 p95（区間上限）	쿼리 지연 시간 p95 (구간 상한)	Latencia p95 de consulta (límite superior del intervalo)	Latence p95 des requêtes (borne supérieure de classe)	Suchlatenz p95 (Intervallobergrenze)	Latência p95 das consultas (limite superior da faixa)
Snapshot build latency p95 (bucket upper bound)	快照构建耗时 p95（分桶上界）	快照建置耗時 p95（區間上限）	スナップショット構築時間 p95（区間上限）	스냅샷 구축 시간 p95 (구간 상한)	Duración p95 de creación de instantáneas (límite superior)	Durée p95 de création des instantanés (borne supérieure)	Snapshot-Aufbaudauer p95 (Intervallobergrenze)	Tempo p95 de criação de snapshots (limite superior)
Snapshot wait p95 (bucket upper bound)	快照等待耗时 p95（分桶上界）	快照等待耗時 p95（區間上限）	スナップショット待ち時間 p95（区間上限）	스냅샷 대기 시간 p95 (구간 상한)	Espera p95 de instantáneas (límite superior)	Attente p95 des instantanés (borne supérieure)	Snapshot-Wartezeit p95 (Intervallobergrenze)	Espera p95 por snapshots (limite superior)
Plan coverage	查询计划覆盖率	查詢計畫涵蓋率	クエリプランの取得率	쿼리 계획 수집률	Cobertura de planes	Couverture des plans	Abdeckung der Suchpläne	Cobertura dos planos de consulta
Pure index use among known plans	已知计划中仅用索引的占比	已知計畫中僅使用索引的比例	既知のプランのうち索引のみ使う割合	확인된 계획 중 인덱스만 사용하는 비율	Planes conocidos que solo usan el índice	Part des plans connus utilisant uniquement l’index	Bekannte Suchpläne mit reiner Indexnutzung	Planos conhecidos que usam apenas o índice
Plans with no index narrowing	索引未缩小范围的计划	索引未縮小範圍的計畫	索引で絞り込めなかったプラン	인덱스로 범위를 좁히지 못한 계획	Planes en los que el índice no redujo el alcance	Plans sans réduction du périmètre par l’index	Suchpläne ohne Eingrenzung durch den Index	Planos sem redução de escopo pelo índice
Candidate file ratio	候选文件占比	候選檔案比例	候補ファイルの割合	후보 파일 비율	Proporción de archivos candidatos	Part des fichiers candidats	Anteil der Kandidatendateien	Proporção de arquivos candidatos
Current cache inventory	当前缓存盘点	目前的快取盤點	現在のキャッシュ集計	현재 캐시 집계	Inventario actual de la caché	Inventaire actuel du cache	Aktueller Cache-Bestand	Inventário atual do cache
Cache inventory	缓存盘点	快取盤點	キャッシュ集計	캐시 집계	Inventario de la caché	Inventaire du cache	Cache-Bestand	Inventário do cache
Hourly cache inventory	每小时缓存盘点	每小時快取盤點	時間別キャッシュ集計	시간별 캐시 집계	Inventario de caché por hora	Inventaire horaire du cache	Stündlicher Cache-Bestand	Inventário de cache por hora
Hour (UTC)	小时（UTC）	小時（UTC）	時刻（UTC）	시간 (UTC)	Hora (UTC)	Heure (UTC)	Stunde (UTC)	Hora (UTC)
Checkout	检出文件	取出檔案	チェックアウト	체크아웃	Archivos extraídos	Fichiers extraits	Ausgecheckte Dateien	Arquivos extraídos
Index	索引	索引	索引	인덱스	Índice	Index	Index	Índice
Residual	其余文件	其餘檔案	その他	기타	Otros archivos	Fichiers résiduels	Übrige Dateien	Outros arquivos
Measured roots	已测量的缓存根目录	已測量的快取根目錄	計測済みルート	측정한 루트	Raíces medidas	Racines mesurées	Erfasste Stammverzeichnisse	Diretórios raiz medidos
Incomplete latest samples	最近采样不完整的目录	最近取樣不完整的目錄	最新サンプルが不完全なルート	최신 표본이 불완전한 루트	Raíces con la última muestra incompleta	Racines au dernier échantillon incomplet	Stammverzeichnisse mit unvollständiger letzter Stichprobe	Raízes com a última amostra incompleta
Roots with incomplete latest samples	最近采样不完整的根目录	最近取樣不完整的根目錄	最新サンプルが不完全なルート	최신 표본이 불완전한 루트	Raíces con la última muestra incompleta	Racines au dernier échantillon incomplet	Stammverzeichnisse mit unvollständiger letzter Stichprobe	Raízes com a última amostra incompleta
Roots with stale samples	采样已过期的根目录	取樣已過期的根目錄	サンプルが古いルート	오래된 표본이 있는 루트	Raíces con muestras desactualizadas	Racines aux échantillons périmés	Stammverzeichnisse mit veralteten Stichproben	Raízes com amostras desatualizadas
Ready snapshots	可用快照	可用快照	利用可能なスナップショット	사용 가능한 스냅샷	Instantáneas listas	Instantanés disponibles	Verfügbare Snapshots	Snapshots disponíveis
Cached checkout size	检出文件缓存大小	取出檔案的快取大小	チェックアウトキャッシュの容量	체크아웃 캐시 크기	Tamaño en caché de los archivos extraídos	Taille des fichiers extraits en cache	Cache-Größe der ausgecheckten Dateien	Tamanho dos arquivos extraídos em cache
Cached index size	索引缓存大小	索引快取大小	索引キャッシュの容量	인덱스 캐시 크기	Tamaño del índice en caché	Taille de l’index en cache	Cache-Größe des Index	Tamanho do índice em cache
Residual cache size	其余缓存大小	其餘快取大小	その他のキャッシュ容量	기타 캐시 크기	Tamaño del resto de la caché	Taille du cache résiduel	Größe des übrigen Caches	Tamanho do restante do cache
Cache last sampled	缓存最近采样时间	快取最近取樣時間	キャッシュの最終計測	마지막 캐시 측정	Última medición de la caché	Dernière mesure du cache	Letzte Cache-Messung	Última medição do cache
Active snapshot leases	活跃的快照租约	有效的快照租約	有効なスナップショットリース	활성 스냅샷 임대	Reservas de instantáneas activas	Baux d’instantanés actifs	Aktive Snapshot-Leases	Reservas ativas de snapshots
Complete (logical bytes)	完整（逻辑字节）	完整（邏輯位元組）	完全（論理バイト）	전체 (논리 바이트)	Completo (bytes lógicos)	Complet (octets logiques)	Vollständig (logische Bytes)	Completo (bytes lógicos)
Partial (logical bytes)	部分（逻辑字节）	部分（邏輯位元組）	一部（論理バイト）	일부 (논리 바이트)	Parcial (bytes lógicos)	Partiel (octets logiques)	Teilweise (logische Bytes)	Parcial (bytes lógicos)
Cache inventory errors	缓存盘点错误	快取盤點錯誤	キャッシュ集計エラー	캐시 집계 오류	Errores del inventario de caché	Erreurs d’inventaire du cache	Fehler bei der Cache-Bestandsaufnahme	Erros no inventário de cache
{count} bytes	{count} 字节	{count} 位元組	{count} バイト	{count}바이트	{count} bytes	{count} octets	{count} Bytes	{count} bytes
{count} recorded roots (logical bytes)	已记录 {count} 个根目录（逻辑字节）	已記錄 {count} 個根目錄（邏輯位元組）	記録済みルート {count} 件（論理バイト）	기록된 루트 {count}개 (논리 바이트)	{count} raíces registradas (bytes lógicos)	{count} racines enregistrées (octets logiques)	{count} erfasste Stammverzeichnisse (logische Bytes)	{count} raízes registradas (bytes lógicos)
Auto-refresh	自动刷新	自動重新整理	自動更新	자동 새로 고침	Actualización automática	Actualisation automatique	Automatisch aktualisieren	Atualização automática
Off (manual)	关闭（手动）	關閉（手動）	オフ（手動）	끔 (수동)	Desactivada (manual)	Désactivée (manuel)	Aus (manuell)	Desativada (manual)
Every 5s	每 5 秒	每 5 秒	5秒ごと	5초마다	Cada 5 s	Toutes les 5 s	Alle 5 s	A cada 5 s
Every 15s	每 15 秒	每 15 秒	15秒ごと	15초마다	Cada 15 s	Toutes les 15 s	Alle 15 s	A cada 15 s
Every 30s	每 30 秒	每 30 秒	30秒ごと	30초마다	Cada 30 s	Toutes les 30 s	Alle 30 s	A cada 30 s
Every 60s	每 60 秒	每 60 秒	60秒ごと	60초마다	Cada 60 s	Toutes les 60 s	Alle 60 s	A cada 60 s
Send session input	向会话发送消息	向工作階段傳送訊息	セッションにメッセージを送信	세션에 메시지 보내기	Enviar mensaje a la sesión	Envoyer un message à la session	Nachricht an Sitzung senden	Enviar mensagem à sessão
Delivery	发送时机	傳送時機	送信タイミング	전달 시점	Momento de entrega	Moment de la remise	Zeitpunkt der Zustellung	Momento da entrega
Steer at the next turn	在下一轮引导	在下一輪引導	次のターンで指示	다음 턴에 지시	Guiar en el próximo turno	Guider au prochain tour	Im nächsten Schritt eingreifen	Orientar no próximo turno
Follow up after current work	当前工作结束后跟进	目前工作結束後跟進	現在の作業後に追記	현재 작업이 끝나면 후속 메시지 전달	Complementar al terminar el trabajo actual	Faire un suivi après le travail en cours	Nach der aktuellen Arbeit nachfassen	Acompanhar após o trabalho atual
Message	消息	訊息	メッセージ	메시지	Mensaje	Message	Nachricht	Mensagem
Send	发送	傳送	送信	보내기	Enviar	Envoyer	Senden	Enviar
Send input	发送消息	傳送訊息	メッセージを送信	메시지 보내기	Enviar mensaje	Envoyer un message	Nachricht senden	Enviar mensagem
Close	关闭	關閉	閉じる	닫기	Cerrar	Fermer	Schließen	Fechar
Workers are active analysis slots in this server process. Usage updates after completed model turns for streaming agents, or when other invocations finish. Unreported usage stays unavailable; prompt estimates are separate. Entries disappear when an execution settles or the server restarts.	每个工作槽位对应当前进程中正在进行的分析。流式 Agent 在模型轮次结束后更新用量，其他调用在结束时更新。未上报的用量显示为不可用，提示词估算量单列。运行结束或服务重启后，条目会消失。	每個工作槽位對應目前程序中正在進行的分析。串流 Agent 在模型輪次結束後更新用量，其他呼叫在結束時更新。未回報的用量顯示為無可用資料，提示詞估算量單列。執行結束或服務重新啟動後，項目會消失。	ワーカーは現在のサーバープロセスで分析を実行するスロットです。ストリーミングエージェントはモデルのターン完了時、その他は呼び出し完了時に使用量を更新します。使用量が報告されない場合は利用不可と表示し、プロンプトの推定値は別に表示します。実行の終了またはサーバーの再起動で項目は消えます。	워커는 현재 서버 프로세스의 활성 분석 슬롯입니다. 스트리밍 에이전트는 모델 턴이 끝나면, 그 외에는 호출이 끝나면 사용량을 갱신합니다. 보고되지 않은 사용량은 표시할 수 없으며 프롬프트 추정치는 별도로 표시합니다. 실행이 끝나거나 서버가 재시작되면 항목이 사라집니다.	Los workers son plazas de análisis activas en este proceso. El uso se actualiza al terminar cada turno del modelo en agentes con streaming y al finalizar las demás llamadas. El uso no registrado figura como no disponible y las estimaciones del prompt se muestran aparte. Las entradas desaparecen al terminar la ejecución o al reiniciar el servidor.	Les workers sont les créneaux d’analyse actifs de ce processus. L’utilisation est actualisée en fin de tour du modèle pour les agents en streaming et en fin d’appel dans les autres cas. L’utilisation non signalée est indisponible et les estimations du prompt s’affichent séparément. Les entrées disparaissent à la fin de l’exécution ou au redémarrage du serveur.	Worker sind aktive Analyseplätze in diesem Serverprozess. Bei Streaming-Agenten wird der Verbrauch nach jedem Modellschritt aktualisiert, sonst nach dem Aufruf. Nicht gemeldeter Verbrauch ist nicht verfügbar. Prompt-Schätzungen werden getrennt angezeigt. Die Einträge verschwinden, wenn der Durchlauf endet oder der Server neu startet.	Os workers são vagas de análise ativas neste processo. O consumo é atualizado ao fim de cada turno do modelo para agentes com streaming e ao fim das outras chamadas. O consumo não informado fica indisponível e as estimativas do prompt aparecem separadamente. As entradas desaparecem ao fim da execução ou ao reiniciar o servidor.
No running analyses	暂无正在运行的分析	沒有正在執行的分析	実行中の分析はありません	실행 중인 분석이 없습니다	No hay análisis en curso	Aucune analyse en cours	Keine laufenden Analysen	Nenhuma análise em andamento
Running analyses unavailable	无法读取运行中的分析	無法讀取執行中的分析	実行中の分析を取得できません	실행 중인 분석을 가져올 수 없습니다	Análisis en curso no disponibles	Analyses en cours indisponibles	Laufende Analysen nicht verfügbar	Análises em andamento indisponíveis
{count} running · Updated {time}	{count} 项正在运行 · 更新于 {time}	{count} 項正在執行 · 更新於 {time}	{count} 件実行中 · 更新 {time}	실행 중 {count}건 · {time} 업데이트	En curso: {count} · Actualizado a las {time}	En cours : {count} · Mis à jour à {time}	{count} aktiv · Aktualisiert um {time}	Em andamento: {count} · Atualizado às {time}
Displayed snapshot is stale	当前显示的数据已过时	目前顯示的資料已過時	表示中のデータは古くなっています	표시 중인 데이터가 오래되었습니다	Los datos mostrados están desactualizados	Les données affichées ne sont plus à jour	Angezeigte Daten sind veraltet	Os dados exibidos estão desatualizados
Enter a plain-text message up to 8,192 bytes.	请输入不超过 8,192 字节的纯文本消息。	請輸入不超過 8,192 位元組的純文字訊息。	8,192バイト以下のプレーンテキストを入力してください。	8,192바이트 이하의 일반 텍스트 메시지를 입력하세요.	Escribe un mensaje de texto plano de hasta 8192 bytes.	Saisissez un message en texte brut de 8 192 octets maximum.	Geben Sie eine Klartextnachricht mit höchstens 8.192 Bytes ein.	Digite uma mensagem de texto simples com até 8.192 bytes.
Message queued.	消息已加入队列。	訊息已加入佇列。	メッセージをキューに追加しました。	메시지를 대기열에 추가했습니다.	Mensaje en cola.	Message mis en file d’attente.	Nachricht eingereiht.	Mensagem enfileirada.
Message accepted.	消息已接收。	訊息已接收。	メッセージが受理されました。	메시지가 접수되었습니다.	Mensaje aceptado.	Message accepté.	Nachricht angenommen.	Mensagem aceita.
The worker is no longer accepting input.	工作进程已停止接收消息。	工作程序已停止接收訊息。	ワーカーは入力の受け付けを終了しました。	워커가 더 이상 메시지를 받지 않습니다.	El worker ya no acepta mensajes.	Le worker n’accepte plus de messages.	Der Worker nimmt keine Nachrichten mehr an.	O worker não aceita mais mensagens.
The worker reached its message limit.	工作进程已达到消息数量上限。	工作程序已達訊息數量上限。	ワーカーがメッセージ数の上限に達しました。	워커가 메시지 수 제한에 도달했습니다.	El worker alcanzó su límite de mensajes.	Le worker a atteint sa limite de messages.	Der Worker hat sein Nachrichtenlimit erreicht.	O worker atingiu o limite de mensagens.
The worker rejected this message.	工作进程拒绝了这条消息。	工作程序拒絕了這則訊息。	ワーカーがこのメッセージを拒否しました。	워커가 이 메시지를 거부했습니다.	El worker rechazó el mensaje.	Le worker a rejeté ce message.	Der Worker hat die Nachricht abgelehnt.	O worker rejeitou esta mensagem.
Delivery is unconfirmed. Retry this message to check the same request.	尚未确认送达。重试这条消息可检查同一次请求。	尚未確認送達。重試這則訊息可檢查同一次請求。	配信を確認できません。同じメッセージを再送すると、同じリクエストを確認します。	전달 여부가 확인되지 않았습니다. 이 메시지를 다시 보내면 동일한 요청을 확인합니다.	Entrega sin confirmar. Reintenta el mensaje para comprobar la misma solicitud.	Remise non confirmée. Réessayez le message pour vérifier la même requête.	Zustellung unbestätigt. Senden Sie die Nachricht erneut, um dieselbe Anfrage zu prüfen.	Entrega não confirmada. Tente novamente para verificar a mesma solicitação.
Model / Agent	模型／Agent	模型／Agent	モデル／エージェント	모델/에이전트	Modelo / agente	Modèle / agent	Modell / Agent	Modelo / agente
Started / Elapsed	开始时间／已运行	開始時間／已執行	開始／経過	시작/경과	Inicio / tiempo transcurrido	Début / temps écoulé	Start / verstrichen	Início / tempo decorrido
auto-commit	自动提交评审	自動提交審查	自動コミットレビュー	자동 커밋 검토	Revisión automática de commits	Revue automatique de commits	Automatische Commit-Prüfung	Revisão automática de commits
webhook	Webhook	Webhook	Webhook	Webhook	Webhook	Webhook	Webhook	Webhook
Event	事件	事件	イベント	이벤트	Evento	Événement	Ereignis	Evento
Repo	仓库	儲存庫	リポジトリ	저장소	Repositorio	Dépôt	Repository	Repositório
Target	目标	目標	対象	대상	Destino	Cible	Ziel	Destino
Receipt decision	接收判定	接收判定	受付時の判断	수신 시 결정	Decisión de recepción	Décision à la réception	Entscheidung bei Eingang	Decisão no recebimento
Reason	原因	原因	理由	이유	Motivo	Motif	Grund	Motivo
Receipt history. Decisions describe how an event was accepted, not its current execution status. Check Queue for batch status and Live for running analyses; refresh Live or enable auto-refresh for a current snapshot.	这里记录事件接收时的判定。批次状态请看队列，正在执行的分析请看实时评审。手动刷新或打开自动刷新可查看最新数据。	這裡記錄事件接收時的判定。批次狀態請看佇列，正在執行的分析請看即時審查。手動重新整理或開啟自動重新整理可查看最新資料。	イベント受付時の判断を記録します。バッチの状態はキュー、実行中の分析は「実行中」で確認できます。最新情報を取得するには手動または自動で更新してください。	이벤트를 받은 시점의 결정을 기록합니다. 배치 상태는 대기열에서, 실행 중인 분석은 실시간 검토에서 확인하세요. 새로 고침하거나 자동 새로 고침을 켜면 최신 데이터를 볼 수 있습니다.	Historial de decisiones al recibir cada evento. Consulta Cola para ver los lotes y En curso para ver los análisis activos. Actualiza la vista en curso para obtener los datos más recientes.	Historique des décisions prises à la réception. Consultez la file d’attente pour les lots et En cours pour les analyses actives. Actualisez la vue En cours pour obtenir les dernières données.	Verlauf der Entscheidungen beim Ereigniseingang. Den Stapelstatus finden Sie in der Warteschlange, aktive Analysen unter Laufende Prüfungen. Aktualisieren Sie die Ansicht für den neuesten Stand.	Histórico de decisões ao receber eventos. Consulte a Fila para ver os lotes e Em andamento para as análises ativas. Atualize a lista em andamento para ver os dados mais recentes.
execution accepted	已接受执行	已接受執行	実行受付済み	실행 접수됨	Ejecución aceptada	Exécution acceptée	Ausführung angenommen	Execução aceita
queued at receipt	接收时已入队	接收時已入佇列	受付時にキュー登録	수신 시 대기열에 추가됨	En cola al recibir	Mis en file à la réception	Bei Eingang eingereiht	Enfileirado no recebimento
deferred at receipt	接收时已推迟	接收時已延後	受付時に保留	수신 시 연기됨	Aplazado al recibir	Différé à la réception	Bei Eingang zurückgestellt	Adiado no recebimento
No events	暂无事件	沒有事件	イベントがありません	이벤트가 없습니다	Sin eventos	Aucun événement	Keine Ereignisse	Sem eventos
Stuck / terminal (dead, skipped)	停滞／终态（失败、跳过）	停滯／終態（失敗、略過）	停滞／終了（失敗、スキップ）	정체/종료 (실패, 건너뜀)	Atascados o cerrados (fallidos u omitidos)	Bloqués ou terminés (échoués ou ignorés)	Blockiert oder beendet (fehlgeschlagen, übersprungen)	Parados ou encerrados (com falha ou ignorados)
Waiting retry	等待重试	等待重試	再試行待ち	재시도 대기	En espera de reintento	En attente de relance	Wartet auf Wiederholung	Aguardando nova tentativa
Active	活动中	進行中	稼働中	진행 중	Activos	Actifs	Aktiv	Ativos
Completed	已完成	已完成	完了	완료	Completados	Terminés	Abgeschlossen	Concluídos
Created	创建时间	建立時間	作成日時	생성 시간	Creación	Création	Erstellt	Criação
Range	范围	範圍	範囲	범위	Rango	Plage	Bereich	Intervalo
Attempt	尝试次数	嘗試次數	試行	시도	Intento	Tentative	Versuch	Tentativa
Retry at	重试时间	重試時間	再試行予定	재시도 시간	Volver a intentar a las	Relance prévue	Wiederholung um	Hora da nova tentativa
Last error	最后一次错误	最後一次錯誤	直近のエラー	최근 오류	Último error	Dernière erreur	Letzter Fehler	Último erro
Batches: {count}	批次：{count}	批次：{count}	バッチ：{count} 件	배치: {count}개	Lotes: {count}	Lots : {count}	Stapel: {count}	Lotes: {count}
No batches for this filter	没有符合筛选条件的批次	沒有符合篩選條件的批次	条件に一致するバッチがありません	필터에 맞는 배치가 없습니다	Ningún lote coincide con el filtro	Aucun lot ne correspond au filtre	Keine Stapel für diesen Filter	Nenhum lote corresponde ao filtro
Automatic commit batches. A terminal failure consumes one automatic recovery (attempt budget reset); if that retry fails the batch is skipped and the stream continues. Use Retry to re-arm a dead/skipped batch manually — re-execution may re-publish output that the failed attempt already delivered.	自动提交评审批次在终态失败时会自动恢复一次，并重置可尝试次数。恢复后仍失败则跳过该批次，继续处理后续批次。“重试”可手动恢复终态失败或已跳过的批次，可能重复发布上次已交付的结果。	自動提交審查批次在終態失敗時會自動復原一次，並重設可嘗試次數。復原後仍失敗則略過該批次，繼續處理後續批次。「重試」可手動復原已失敗或略過的批次，可能重複發佈上次已交付的結果。	自動コミットレビューのバッチが最終的に失敗すると、試行回数をリセットして一度だけ自動復旧します。再試行にも失敗すると次のバッチへ進みます。「再試行」で失敗やスキップしたバッチを手動で復旧できます。すでに公開された結果が再公開される場合があります。	자동 커밋 검토 배치가 최종적으로 실패하면 시도 한도를 초기화하고 한 번 자동으로 복구합니다. 복구 후에도 실패하면 해당 배치를 건너뛰고 다음으로 진행합니다. 재시도로 실패하거나 건너뛴 배치를 다시 실행할 수 있으며 기존 결과가 다시 게시될 수 있습니다.	Los lotes de commits tienen una recuperación automática tras un fallo definitivo. Se restablece el límite de intentos y, si vuelven a fallar, se omiten y se continúa con los demás. Reintentar puede volver a publicar resultados ya entregados.	Les lots de commits bénéficient d’une récupération automatique en cas d’échec définitif. Le nombre de tentatives est remis à zéro. Si le lot échoue encore, il est ignoré et le flux continue. Relancer peut publier de nouveau des résultats déjà envoyés.	Auch nach einem endgültigen Fehler wird ein Commit-Stapel einmal automatisch wiederhergestellt. Das Versuchslimit wird zurückgesetzt. Schlägt auch die Wiederholung fehl, wird der Stapel übersprungen. Eine manuelle Wiederholung kann bereits veröffentlichte Ergebnisse erneut veröffentlichen.	Lotes de commits têm uma recuperação automática após falha definitiva, com reinício do limite de tentativas. Se falharem novamente, o fluxo segue com os próximos lotes. Tentar novamente pode republicar resultados já enviados.
Cancel	取消	取消	キャンセル	취소	Cancelar	Annuler	Abbrechen	Cancelar
Retry	重试	重試	再試行	재시도	Reintentar	Relancer	Wiederholen	Tentar novamente
Requeue	重新入队	重新加入佇列	キューに戻す	대기열에 다시 추가	Volver a poner en cola	Remettre en file	Erneut einreihen	Reenfileirar
Re-review	重新评审	重新審查	再レビュー	다시 검토	Volver a revisar	Relancer la revue	Erneut prüfen	Revisar novamente
Terminate	终止	終止	終了	종료	Terminar	Arrêter	Beenden	Encerrar
Re-arm this batch for re-execution? A failed attempt may already have published output; the retry may publish it again.	重新执行此批次？上次失败前可能已发布部分结果，重试可能重复发布。	重新執行此批次？上次失敗前可能已發佈部分結果，重試可能重複發佈。	このバッチを再実行しますか？前回公開された結果が再公開される場合があります。	이 배치를 다시 실행하시겠습니까? 이전에 게시된 결과가 다시 게시될 수 있습니다.	¿Volver a ejecutar el lote? Los resultados ya publicados pueden volver a publicarse.	Relancer ce lot ? Les résultats déjà publiés pourraient être publiés à nouveau.	Diesen Stapel erneut ausführen? Bereits veröffentlichte Ergebnisse können erneut veröffentlicht werden.	Executar o lote novamente? Resultados já publicados podem ser republicados.
Cancel this batch? A running execution is aborted (any already-published output stays); a queued batch is closed terminally and never executes.	取消此批次？正在运行的任务会被终止，已发布的结果会保留。尚在队列中的批次会直接关闭，不再执行。	取消此批次？正在執行的工作會終止，已發佈的結果會保留。尚在佇列中的批次會直接關閉，不再執行。	このバッチをキャンセルしますか？実行中の場合は中止しますが、公開済みの結果は残ります。待機中なら実行せずに終了します。	이 배치를 취소하시겠습니까? 실행 중인 작업은 중단되고 게시된 결과는 유지됩니다. 대기 중인 배치는 실행하지 않고 종료합니다.	¿Cancelar el lote? Si está en curso se detendrá y conservará lo publicado. Si está en cola se cerrará sin ejecutarse.	Annuler ce lot ? Une exécution en cours sera arrêtée et ses résultats publiés resteront en place. Un lot en attente sera fermé sans s’exécuter.	Diesen Stapel abbrechen? Laufende Ausführungen enden und bereits veröffentlichte Ergebnisse bleiben erhalten. Wartende Stapel werden ohne Ausführung geschlossen.	Cancelar este lote? Uma execução em andamento será interrompida e o que já foi publicado será preservado. Um lote na fila será encerrado sem executar.
Clear this batch's retry backoff and dispatch it immediately?	取消此批次的重试等待并立即派发？	取消此批次的重試等待並立即派送？	再試行の待機時間を解除して、すぐに実行しますか？	재시도 대기 시간을 건너뛰고 지금 배치를 실행하시겠습니까?	¿Omitir la espera de reintento y enviar el lote de inmediato?	Supprimer le délai de relance et envoyer ce lot immédiatement ?	Wartezeit vor der Wiederholung überspringen und Stapel sofort ausführen?	Ignorar a espera da nova tentativa e disparar o lote imediatamente?
Start a re-review of this run against the current configuration?	按当前配置重新评审这次运行？	按目前設定重新審查這次執行？	現在の設定でこの実行を再レビューしますか？	현재 설정으로 이 실행을 다시 검토하시겠습니까?	¿Volver a revisar la ejecución con la configuración actual?	Relancer la revue avec la configuration actuelle ?	Diesen Durchlauf mit der aktuellen Konfiguration erneut prüfen?	Revisar esta execução com a configuração atual?
Terminate this review? Output already published will remain.	终止这次评审？已发布的结果会保留。	終止這次審查？已發佈的結果會保留。	このレビューを終了しますか？公開済みの結果は残ります。	이 검토를 종료하시겠습니까? 이미 게시된 결과는 유지됩니다.	¿Terminar la revisión? Se conservarán los resultados publicados.	Arrêter cette revue ? Les résultats déjà publiés resteront en place.	Diese Prüfung beenden? Bereits veröffentlichte Ergebnisse bleiben erhalten.	Encerrar esta revisão? Os resultados já publicados serão mantidos.
Re-armed {id}…	已安排重试 {id}…	已安排重試 {id}…	{id}… を再試行に設定しました	{id}… 재시도가 예약됨	Reintento programado para {id}…	Relance programmée pour {id}…	{id}… für Wiederholung vorgemerkt	Nova tentativa agendada para {id}…
Cancelled {id}…	已取消 {id}…	已取消 {id}…	{id}… をキャンセルしました	{id}… 취소됨	Se canceló {id}…	{id}… annulé	{id}… abgebrochen	{id}… cancelado
Requeued {id}…	已重新入队 {id}…	已重新加入佇列 {id}…	{id}… をキューに戻しました	{id}… 대기열에 다시 추가됨	{id}… volvió a la cola	{id}… remis en file	{id}… erneut eingereiht	{id}… voltou à fila
Termination requested	已请求终止	已要求終止	終了を要求しました	종료 요청됨	Terminación solicitada	Arrêt demandé	Beendigung angefordert	Encerramento solicitado
Re-review started (run {id}…)	已开始重新评审（运行 {id}…）	已開始重新審查（執行 {id}…）	再レビューを開始しました（実行 {id}…）	다시 검토 시작됨 (실행 {id}…)	Nueva revisión iniciada (ejecución {id}…)	Revue relancée (exécution {id}…)	Erneute Prüfung gestartet (Durchlauf {id}…)	Nova revisão iniciada (execução {id}…)
Refresh failed: {error}	刷新失败：{error}	重新整理失敗：{error}	更新失敗：{error}	새로 고침 실패: {error}	Error al actualizar: {error}	Échec de l’actualisation : {error}	Aktualisierung fehlgeschlagen: {error}	Falha ao atualizar: {error}
Retry failed: {error}	重试失败：{error}	重試失敗：{error}	再試行失敗：{error}	재시도 실패: {error}	Error al reintentar: {error}	Échec de la relance : {error}	Wiederholung fehlgeschlagen: {error}	Falha na nova tentativa: {error}
Cancel failed: {error}	取消失败：{error}	取消失敗：{error}	キャンセル失敗：{error}	취소 실패: {error}	Error al cancelar: {error}	Échec de l’annulation : {error}	Abbruch fehlgeschlagen: {error}	Falha ao cancelar: {error}
Requeue failed: {error}	重新入队失败：{error}	重新加入佇列失敗：{error}	キューへの再登録に失敗しました：{error}	대기열에 다시 추가하지 못했습니다: {error}	Error al volver a poner en cola: {error}	Échec de la remise en file : {error}	Erneutes Einreihen fehlgeschlagen: {error}	Falha ao reenfileirar: {error}
Terminate failed: {error}	终止失败：{error}	終止失敗：{error}	終了に失敗しました：{error}	종료 실패: {error}	Error al terminar: {error}	Échec de l’arrêt : {error}	Beendigung fehlgeschlagen: {error}	Falha ao encerrar: {error}
Re-review failed: {error}	重新评审失败：{error}	重新審查失敗：{error}	再レビュー失敗：{error}	다시 검토에 실패했습니다: {error}	Error al volver a revisar: {error}	Échec de la nouvelle revue : {error}	Erneute Prüfung fehlgeschlagen: {error}	Falha ao revisar novamente: {error}
Providers	供应商	供應商	プロバイダー	제공업체	Proveedores	Fournisseurs	Anbieter	Provedores
Model groups	模型组	模型群組	モデルグループ	모델 그룹	Grupos de modelos	Groupes de modèles	Modellgruppen	Grupos de modelos
Triggers	触发器	觸發器	トリガー	트리거	Disparadores	Déclencheurs	Auslöser	Gatilhos
Channels	输出渠道	輸出管道	出力チャンネル	출력 채널	Canales	Canaux	Kanäle	Canais
Routing	选路	路由	ルーティング	라우팅	Enrutamiento	Routage	Routing	Roteamento
Templates	模板	範本	テンプレート	템플릿	Plantillas	Modèles	Vorlagen	Modelos
Prompts	提示词	提示詞	プロンプト	프롬프트	Prompts	Prompts	Prompts	Prompts
Agent	Agent	Agent	エージェント	에이전트	Agente	Agent	Agent	Agente
Review	评审	審查	レビュー	검토	Revisión	Revue	Prüfung	Revisão
Workspaces	工作区	工作區	ワークスペース	작업 공간	Espacios de trabajo	Espaces de travail	Arbeitsbereiche	Espaços de trabalho
IM connections	即时通信连接	即時通訊連線	チャット連携	메신저 연결	Conexiones de mensajería	Connexions de messagerie	Messenger-Verbindungen	Conexões de mensagens
IM command bindings	即时通信命令绑定	即時通訊命令繫結	チャットコマンドの関連付け	메신저 명령 연결	Vínculos de comandos de mensajería	Associations de commandes de messagerie	Messenger-Befehlszuordnungen	Vínculos de comandos de mensagens
Advanced	高级	進階	詳細設定	고급	Avanzado	Avancé	Erweitert	Avançado
Versions	版本记录	版本記錄	バージョン履歴	버전 기록	Versiones	Versions	Versionen	Versões
Identity	标识	識別資料	識別情報	식별 정보	Identidad	Identité	Identität	Identidade
Connection	连接	連線	接続	연결	Conexión	Connexion	Verbindung	Conexão
Name	名称	名稱	名前	이름	Nombre	Nom	Name	Nome
Kind	类型	類型	種類	유형	Tipo	Type	Typ	Tipo
Enabled	已启用	已啟用	有効	활성화됨	Habilitado	Activé	Aktiviert	Ativado
Disabled	已禁用	已停用	無効	비활성화됨	Deshabilitado	Désactivé	Deaktiviert	Desativado
Budget	预算	預算	予算	예산	Presupuesto	Budget	Budget	Orçamento
Model catalog	模型目录	模型目錄	モデルカタログ	모델 카탈로그	Catálogo de modelos	Catalogue de modèles	Modellkatalog	Catálogo de modelos
Code search index	代码搜索索引	程式碼搜尋索引	コード検索インデックス	코드 검색 인덱스	Índice de búsqueda de código	Index de recherche de code	Codesuchindex	Índice de busca de código
Save	保存	儲存	保存	저장	Guardar	Enregistrer	Speichern	Salvar
Edit	编辑	編輯	編集	편집	Editar	Modifier	Bearbeiten	Editar
View	查看	檢視	表示	보기	Ver	Voir	Anzeigen	Ver
Enable	启用	啟用	有効にする	활성화	Habilitar	Activer	Aktivieren	Ativar
Disable	禁用	停用	無効にする	비활성화	Deshabilitar	Désactiver	Deaktivieren	Desativar
Delete	删除	刪除	削除	삭제	Eliminar	Supprimer	Löschen	Excluir
＋ Add	＋ 添加	＋ 新增	＋ 追加	＋ 추가	＋ Añadir	＋ Ajouter	＋ Hinzufügen	＋ Adicionar
Preview	预览	預覽	プレビュー	미리보기	Vista previa	Aperçu	Vorschau	Prévia
Set value	设置值	設定值	値を設定	값 설정	Asignar valor	Définir la valeur	Wert festlegen	Definir valor
Clear (use default)	清除（使用默认值）	清除（使用預設值）	解除（既定値を使用）	지우기 (기본값 사용)	Borrar (usar valor predeterminado)	Effacer (utiliser la valeur par défaut)	Löschen (Standardwert verwenden)	Limpar (usar valor padrão)
Clear stored value	清除已保存的值	清除已儲存的值	保存済みの値を削除	저장된 값 지우기	Borrar valor guardado	Effacer la valeur enregistrée	Gespeicherten Wert löschen	Limpar valor salvo
Copy as new database config	复制为新数据库配置	複製為新資料庫設定	新しいデータベース設定としてコピー	새 데이터베이스 설정으로 복사	Copiar como nueva configuración en la base de datos	Copier en tant que nouvelle configuration en base	Als neue Datenbankkonfiguration kopieren	Copiar como nova configuração no banco de dados
Check pending save	检查待确认的保存	檢查待確認的儲存	保存状況を確認	보류 중인 저장 확인	Comprobar guardado pendiente	Vérifier l’enregistrement en attente	Ausstehenden Speichervorgang prüfen	Verificar salvamento pendente
Publish staged changes	发布暂存的变更	發佈暫存的變更	保留中の変更を公開	준비된 변경 사항 게시	Publicar cambios preparados	Publier les modifications préparées	Vorgemerkte Änderungen veröffentlichen	Publicar alterações preparadas
Discard staged changes	丢弃暂存的变更	捨棄暫存的變更	保留中の変更を破棄	준비된 변경 사항 취소	Descartar cambios preparados	Abandonner les modifications préparées	Vorgemerkte Änderungen verwerfen	Descartar alterações preparadas
Keep my changes and retry	保留我的变更并重试	保留我的變更並重試	変更を保持して再試行	변경 사항을 유지하고 재시도	Conservar mis cambios y reintentar	Conserver mes modifications et réessayer	Änderungen behalten und erneut versuchen	Manter minhas alterações e tentar novamente
Reload latest	重新加载最新配置	重新載入最新設定	最新の設定を再読み込み	최신 설정 다시 불러오기	Cargar la configuración más reciente	Recharger la dernière configuration	Neueste Konfiguration laden	Recarregar configuração mais recente
Apply preset	应用预设	套用預設	プリセットを適用	사전 설정 적용	Aplicar ajuste predefinido	Appliquer le préréglage	Voreinstellung anwenden	Aplicar predefinição
Workspace review routing	工作区评审选路	工作區審查路由	ワークスペースのレビュールーティング	작업 공간 검토 라우팅	Enrutamiento de revisiones del espacio de trabajo	Routage des revues de l’espace de travail	Prüfungsrouting des Arbeitsbereichs	Roteamento de revisões do espaço de trabalho
Routing quality evaluation	选路质量评估	路由品質評估	ルーティング品質の評価	라우팅 품질 평가	Evaluación de calidad del enrutamiento	Évaluation de la qualité du routage	Bewertung der Routing-Qualität	Avaliação da qualidade do roteamento
Evaluation sampling rate (0–1)	评估抽样率（0–1）	評估抽樣率（0–1）	評価サンプリング率（0～1）	평가 표본 추출 비율 (0–1)	Tasa de muestreo para evaluación (0–1)	Taux d’échantillonnage pour l’évaluation (0–1)	Stichprobenrate für die Bewertung (0–1)	Taxa de amostragem para avaliação (0–1)
Sample rate	抽样率	抽樣率	サンプリング率	표본 추출 비율	Tasa de muestreo	Taux d’échantillonnage	Stichprobenrate	Taxa de amostragem
Simple shadow sampling rate	简单档影子对照抽样率	簡單檔影子對照抽樣率	単純ルートのシャドー比較サンプリング率	단순 경로 섀도 비교 표본 추출 비율	Tasa de muestreo para comparar rutas simples	Taux d’échantillonnage des comparaisons de routes simples	Stichprobenrate für Vergleich einfacher Routen	Taxa de amostragem para comparar rotas simples
Complex replay sampling rate	复杂档反向对照抽样率	複雜檔反向對照抽樣率	複雑ルートの逆比較サンプリング率	복잡 경로 역방향 비교 표본 추출 비율	Tasa de muestreo para comparar rutas complejas	Taux d’échantillonnage des comparaisons de routes complexes	Stichprobenrate für Vergleich komplexer Routen	Taxa de amostragem para comparar rotas complexas
Minimum effective routing samples per tier	各档最小有效样本数	各檔最小有效樣本數	各ルートの最小有効サンプル数	등급별 최소 유효 표본 수	Mínimo de muestras efectivas por nivel	Nombre minimal d’échantillons effectifs par niveau	Mindestzahl wirksamer Stichproben je Stufe	Mínimo de amostras efetivas por nível
Daily shadow budget (USD)	影子对照日预算（美元）	影子對照日預算（美元）	シャドー比較の日次予算（USD）	섀도 비교 일일 예산 (USD)	Presupuesto diario de comparaciones (USD)	Budget quotidien des comparaisons (USD)	Tagesbudget für Vergleichsläufe (USD)	Orçamento diário de comparações (USD)
Maximum concurrent shadow jobs	最大并发影子对照数	最大並行影子對照數	シャドー比較の最大同時実行数	최대 동시 섀도 작업 수	Máximo de comparaciones simultáneas	Nombre maximal de comparaisons simultanées	Maximal gleichzeitige Vergleichsläufe	Máximo de comparações simultâneas
Committed {time}	提交于 {time}	提交於 {time}	コミット {time}	커밋 {time}	Commit del {time}	Commit du {time}	Commit vom {time}	Commit em {time}
Worker {id}	工作槽位 {id}	工作槽位 {id}	ワーカー {id}	워커 {id}	Worker {id}	Worker {id}	Worker {id}	Worker {id}
Run {id}	运行 {id}	執行 {id}	実行 {id}	실행 {id}	Ejecución {id}	Exécution {id}	Durchlauf {id}	Execução {id}
attempt {count}	尝试 {count}	嘗試 {count}	試行 {count}	시도 {count}	Intento {count}	Tentative {count}	Versuch {count}	Tentativa {count}
Usage unavailable	暂无用量数据	無可用用量資料	使用量を取得できません	사용량을 가져올 수 없습니다	Uso no disponible	Utilisation indisponible	Verbrauch nicht verfügbar	Consumo indisponível
~{count} est. prompt	提示词约 {count} Token	提示詞約 {count} Token	推定プロンプト ~{count}	프롬프트 추정치 약 {count}	Prompt estimado: ~{count}	Prompt estimé : ~{count}	Prompt-Schätzung: ~{count}	Prompt estimado: ~{count}
Retries {count}	重试 {count}	重試 {count}	再試行 {count}	재시도 {count}	Reintentos {count}	Relances {count}	Wiederholungen {count}	Tentativas {count}
Fallbacks {count}	回退 {count}	回退 {count}	フォールバック {count}	대체 {count}	Alternativas {count}	Replis {count}	Ausweichversuche {count}	Alternativas {count}
Success: {count}	成功：{count}	成功：{count}	成功：{count}	성공: {count}	Correctas: {count}	Réussies : {count}	Erfolgreich: {count}	Bem-sucedidas: {count}
Skipped: {count}	跳过：{count}	略過：{count}	スキップ：{count}	건너뜀: {count}	Omitidas: {count}	Ignorées : {count}	Übersprungen: {count}	Ignoradas: {count}
In {count} runs	涉及 {count} 次运行	涉及 {count} 次執行	{count} 件の実行	실행 {count}건에서	En {count} ejecuciones	Dans {count} exécutions	In {count} Durchläufen	Em {count} execuções
+{added} / -{deleted} lines	行数 +{added} / -{deleted}	行數 +{added} / -{deleted}	行数 +{added} / -{deleted}	줄 수 +{added} / -{deleted}	+{added} / -{deleted} líneas	+{added} / -{deleted} lignes	+{added} / -{deleted} Zeilen	+{added} / -{deleted} linhas
In: {input} / Out: {output}	输入：{input} / 输出：{output}	輸入：{input} / 輸出：{output}	入力：{input} / 出力：{output}	입력: {input} / 출력: {output}	Entrada: {input} / Salida: {output}	Entrée : {input} / Sortie : {output}	Eingabe: {input} / Ausgabe: {output}	Entrada: {input} / Saída: {output}
Hit: {hit} / Miss: {miss}	命中：{hit} / 未命中：{miss}	命中：{hit} / 未命中：{miss}	ヒット：{hit} / ミス：{miss}	적중: {hit} / 미스: {miss}	Aciertos: {hit} / Fallos: {miss}	Succès : {hit} / Défauts : {miss}	Treffer: {hit} / Fehlschläge: {miss}	Acertos: {hit} / Falhas: {miss}
~{count} est. (agent usage unavailable)	估算约 {count}（Agent 未报告用量）	估算約 {count}（Agent 未回報用量）	推定 ~{count}（エージェント使用量は利用不可）	추정치 약 {count} (에이전트 사용량 없음)	~{count} estimados (uso del agente no disponible)	~{count} estimés (utilisation de l’agent indisponible)	Geschätzt ~{count} (Agentenverbrauch nicht verfügbar)	~{count} estimados (consumo do agente indisponível)
`;
}
