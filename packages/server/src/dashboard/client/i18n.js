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
      for (const node of document.querySelectorAll("[data-i18n-dynamic-aria]")) {
        node.setAttribute("aria-label", text(node.dataset.i18nDynamicAria));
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
Model request completed	模型请求已完成	模型請求已完成	モデルのリクエスト完了	모델 요청 완료	Solicitud de modelo completada	Requête au modèle terminée	Modellanfrage abgeschlossen	Solicitação do modelo concluída
Filter findings	筛选问题	篩選問題	指摘を絞り込む	문제 필터링	Filtrar hallazgos	Filtrer les constats	Befunde filtern	Filtrar achados
No findings	零发现	零發現	指摘なし	발견 없음	Sin hallazgos	Aucun constat	Keine Befunde	Sem achados
Specialist agents	专项 Agent	專項 Agent	専門エージェント	전문 에이전트	Agentes especializados	Agents spécialisés	Spezialagenten	Agentes especializados
Assigned	已分配	已分配	割り当て済み	배정됨	Asignados	Affectés	Zugewiesen	Atribuídos
No assignment recorded	没有分配记录	沒有分配記錄	割り当て記録なし	배정 기록 없음	Sin asignación registrada	Aucune affectation enregistrée	Keine Zuweisung erfasst	Nenhuma atribuição registrada
Latest 20 runs	最近 20 次运行	最近 20 次執行	直近 20 件	최근 실행 20건	Últimas 20 ejecuciones	20 dernières exécutions	Letzte 20 Läufe	Últimas 20 execuções
Failures and timeouts	失败和超时	失敗與逾時	失敗とタイムアウト	실패 및 시간 초과	Fallos y tiempos de espera agotados	Échecs et délais dépassés	Fehler und Zeitüberschreitungen	Falhas e tempos esgotados
Most tokens first	按 Token 用量从高到低	依 Token 用量遞減	トークン数の多い順	토큰 사용량 내림차순	Más tokens primero	Plus de tokens en premier	Höchster Tokenverbrauch zuerst	Mais tokens primeiro
Check reported findings	核对报告中的问题	核對報告中的問題	報告された指摘を確認	보고된 문제 검토	Comprobar hallazgos	Vérifier les constats	Gemeldete Befunde prüfen	Verificar achados
Only explicit user reports count. No reply counts as no reported false positive. Manual decisions are separate.	只有用户明确回复误判才计入反馈。未回复按未报误判统计，人工裁决另计。	只有使用者明確回覆誤判才計入回饋。未回覆視為未回報誤判，人工裁決另計。	明示的な誤検出の報告だけを数えます。返信がなければ報告なしとし、手動判定は別に集計します。	명시적인 오탐 신고만 셉니다. 응답이 없으면 신고 없음으로 보고 수동 판정은 따로 집계합니다.	Solo cuentan los avisos explícitos. Sin respuesta no hay aviso de falso positivo. Los dictámenes manuales se cuentan aparte.	Seuls les signalements explicites comptent. Sans réponse, aucun faux positif signalé. Les décisions manuelles sont comptées à part.	Nur ausdrückliche Meldungen zählen. Keine Antwort gilt als keine Fehlalarmmeldung. Manuelle Entscheidungen zählen separat.	Só contam relatos explícitos. Sem resposta, não há relato de falso positivo. Decisões manuais são contadas à parte.
User-reported false positives	用户反馈误判率	使用者回報誤判率	誤検出の報告率	사용자 오탐 신고율	Falsos positivos señalados	Faux positifs signalés	Gemeldete Fehlalarme	Falsos positivos relatados
Explicit reports / all findings	收到明确误判反馈的问题数 / 全部报告问题数	收到明確誤判回饋的問題數 / 全部報告問題數	誤検出の報告がある指摘 / 全指摘	명시적 오탐 신고 항목 / 전체 항목	Avisos explícitos / todos los hallazgos	Signalements explicites / tous les constats	Explizite Meldungen / alle Befunde	Relatos explícitos / todos os achados
No manual decision	未人工裁决	未人工裁決	手動判定なし	수동 판정 없음	Sin decisión manual	Sans décision manuelle	Keine manuelle Entscheidung	Sem decisão manual
Unclassified	未分类	未分類	未分類	미분류	Sin clasificar	Non classé	Nicht klassifiziert	Sem classificação
Not audited (optional)	未抽检（可选）	未抽檢（選用）	未検査（任意）	미검사(선택 사항)	Sin auditar (opcional)	Non audité (facultatif)	Ungeprüft (optional)	Sem auditoria (opcional)
Auditing is optional. Unaudited runs require no action and do not affect sample rates.	抽检自愿进行。未抽检的运行无需处理，不影响抽检指标。	抽檢為選用。未抽檢的執行無需處理，不影響抽檢指標。	検査は任意です。未検査の実行は対応不要で、検査結果の比率にも影響しません。	검사는 선택 사항입니다. 미검사 실행은 조치가 필요 없으며 표본 지표에 영향을 주지 않습니다.	La auditoría es opcional. Las ejecuciones sin auditar no requieren acción ni afectan a las tasas.	L’audit est facultatif. Les exécutions non contrôlées ne demandent aucune action et ne modifient pas les taux.	Die Prüfung ist optional. Ungeprüfte Läufe erfordern keine Aktion und ändern die Stichprobenwerte nicht.	A auditoria é opcional. Execuções não auditadas não exigem ação nem afetam as taxas.
Run ID	运行 ID	執行 ID	実行 ID	실행 ID	ID de ejecución	ID d’exécution	Lauf-ID	ID de execução
Timed out	执行超时	執行逾時	タイムアウト	시간 초과	Tiempo agotado	Délai dépassé	Zeitüberschreitung	Tempo esgotado
Agent exited	Agent 异常退出	Agent 異常結束	エージェント異常終了	에이전트 비정상 종료	Error al salir del agente	Arrêt anormal de l’agent	Agent abgebrochen	Falha ao encerrar o agente
Service restarted	服务重启中断	服務重啟中斷	サービス再起動で中断	서비스 다시 시작으로 중단	Servicio reiniciado	Service redémarré	Dienst neu gestartet	Serviço reiniciado
No findings in these reports. Check the workspace, PR and dates.	当前范围内没有可核对的问题。请检查工作区、PR 编号和时间范围。	目前範圍內沒有可核對的問題。請檢查工作區、PR 編號和時間範圍。	指摘がありません。ワークスペース、PR、期間を確認してください。	문제가 없습니다. 작업 공간, PR, 기간을 확인하세요.	Sin hallazgos. Comprueba espacio, PR y fechas.	Aucun constat. Vérifiez l’espace, la PR et les dates.	Keine Befunde. Arbeitsbereich, PR und Zeitraum prüfen.	Sem achados. Verifique espaço, PR e datas.
Decided / reported findings	已判定数 / 报告问题数	已判定數 / 報告問題數	判定済み / 指摘数	판정 완료 / 보고된 문제	Decididos / informados	Tranchés / signalés	Entschieden / gemeldet	Decididos / relatados
False positives / decided findings	误报数 / 已判定数	誤報數 / 已判定數	誤検出 / 判定済み	오탐 / 판정 완료	Falsos positivos / decididos	Faux positifs / tranchés	Fehlalarme / entschieden	Falsos positivos / decididos
Harmful / verified suggestions	有害建议数 / 已核实建议数	有害建議數 / 已核實建議數	有害な提案 / 検証済み	유해 제안 / 검증된 제안	Dañinas / verificadas	Nuisibles / vérifiées	Schädlich / geprüft	Nocivas / verificadas
Duplicates / new, duplicate and recurring findings	重复数 /（新报 + 重复 + 复发）	重複數 /（新報 + 重複 + 復發）	重複 /（新規 + 重複 + 再発）	중복 / (신규 + 중복 + 재발)	Duplicados / (nuevos + duplicados + recurrentes)	Doublons / (nouveaux + doublons + récurrents)	Duplikate / (neu + doppelt + erneut)	Duplicados / (novos + duplicados + recorrentes)
Confirmed / decided findings	确认缺陷数 / 已判定数	確認缺陷數 / 已判定數	確認済み不具合 / 判定済み	확인된 결함 / 판정 완료	Confirmados / decididos	Confirmés / tranchés	Bestätigt / entschieden	Confirmados / decididos
With feedback / reported findings	收到反馈的问题数 / 报告问题数	收到回饋的問題數 / 報告問題數	反応あり / 指摘数	피드백 있음 / 보고된 문제	Con comentarios / informados	Avec retours / signalés	Mit Feedback / gemeldet	Com retorno / relatados
Classified / reported findings	已标注发布类型的问题数 / 报告问题数	已標註發布類型的問題數 / 報告問題數	分類済み / 指摘数	분류됨 / 보고된 문제	Clasificados / informados	Classés / signalés	Klassifiziert / gemeldet	Classificados / relatados
Feedback, publication and background checks	反馈、发布与后台检查明细	回饋、發布與背景檢查明細	フィードバック、公開とバックグラウンド検査	피드백, 게시 및 백그라운드 검사	Comentarios, publicación y verificaciones	Retours, publication et vérifications	Feedback, Veröffentlichung und Hintergrundprüfungen	Comentários, publicação e verificações
Audited / completed reviews in this sample	已抽检数 / 样本中已完成的评审数	已抽檢數 / 樣本中已完成的評審數	検査済み / 完了したレビュー	검사 완료 / 완료된 검토	Auditadas / revisiones completadas	Auditées / revues terminées	Geprüft / abgeschlossene Reviews	Auditadas / revisões concluídas
Confirmed / (confirmed + missed)	确认缺陷数 /（确认缺陷数 + 漏报数）	確認缺陷數 /（確認缺陷數 + 漏報數）	確認済み /（確認済み + 見逃し）	확인 / (확인 + 누락)	Confirmados / (confirmados + omitidos)	Confirmés / (confirmés + omis)	Bestätigt / (bestätigt + übersehen)	Confirmados / (confirmados + omitidos)
False positives / (confirmed + false positives)	误报数 /（确认缺陷数 + 误报数）	誤報數 /（確認缺陷數 + 誤報數）	誤検出 /（確認済み + 誤検出）	오탐 / (확인 + 오탐)	Falsos positivos / (confirmados + falsos positivos)	Faux positifs / (confirmés + faux positifs)	Fehlalarme / (bestätigt + Fehlalarme)	Falsos positivos / (confirmados + falsos positivos)
Audit whole runs to find missed defects. Rates describe audited runs only.	想知道漏了多少缺陷？请核对完整变更，包括报告中没有发现问题的任务。下列比例只代表已抽检的任务。	想知道漏了多少缺陷？請核對完整變更，包含零發現任務。比例只代表已抽檢的任務。	見逃しを探すには変更全体を確認します。比率は検査済みの実行のみが対象です。	누락을 찾으려면 전체 변경을 확인하세요. 비율은 검사한 실행에만 해당합니다.	Revisa cambios completos para detectar omisiones. Las tasas solo describen ejecuciones auditadas.	Vérifiez les changements complets pour détecter les oublis. Les taux concernent les exécutions auditées.	Gesamte Änderungen auf übersehene Fehler prüfen. Die Quoten gelten nur für geprüfte Läufe.	Revise as alterações completas para encontrar omissões. As taxas consideram apenas execuções auditadas.
No completed reviews to audit in the last 30 days.	近 30 天没有可抽检的已完成评审。	近 30 天沒有可抽檢的已完成評審。	過去30日間に検査可能なレビューはありません。	최근 30일간 검사할 완료된 검토가 없습니다.	No hay revisiones completadas para auditar en 30 días.	Aucune revue à auditer sur 30 jours.	Keine prüfbaren Reviews in den letzten 30 Tagen.	Nenhuma revisão concluída em 30 dias para auditar.
Enable review.routing.evaluation.enabled for a workspace to audit runs.	没有可抽检的工作区。请检查工作区的 review.routing.evaluation.enabled 是否已开启。	沒有可抽檢的工作區。請檢查工作區的 review.routing.evaluation.enabled。	検査にはワークスペースの review.routing.evaluation.enabled を有効にします。	작업 공간의 review.routing.evaluation.enabled를 켜세요.	Activa review.routing.evaluation.enabled en un espacio para auditar.	Activez review.routing.evaluation.enabled dans un espace à auditer.	Für Prüfungen review.routing.evaluation.enabled im Arbeitsbereich aktivieren.	Ative review.routing.evaluation.enabled no espaço para auditar.
See direct replies under Review sample audits. Configure review_feedback for PR comparisons.	直接回复结果见「评审抽检」。跨轮核对 PR 时可配置 review_feedback。	直接回覆結果見「評審抽檢」。跨輪核對 PR 時可設定 review_feedback。	直接の返信はレビュー標本検査に表示されます。PR 比較には review_feedback を設定します。	직접 답장은 리뷰 표본 검사에 표시됩니다. PR 비교에는 review_feedback을 설정하세요.	Consulta las respuestas en la auditoría. Configura review_feedback para comparar PR.	Consultez les réponses dans l’audit. Configurez review_feedback pour comparer les PR.	Direkte Antworten erscheinen in der Stichprobenprüfung. Für PR-Vergleiche review_feedback konfigurieren.	Veja as respostas na auditoria. Configure review_feedback para comparar PRs.
Compare findings	对比两轮问题	比較兩輪問題	指摘を比較	결과 비교	Comparar hallazgos	Comparer les constats	Befunde vergleichen	Comparar achados
Publication type	发布类型	發布類型	公開区分	게시 유형	Tipo de publicación	Type de publication	Veröffentlichungsart	Tipo de publicação
Classify	标注	標註	分類する	분류	Clasificar	Classer	Klassifizieren	Classificar
Withdraw classification	撤销标注	撤銷標註	分類を取り消す	분류 취소	Retirar clasificación	Annuler le classement	Klassifizierung zurückziehen	Retirar classificação
New finding	新报问题	新報問題	新規の指摘	새 지적	Nuevo hallazgo	Nouveau constat	Neuer Befund	Novo achado
Repeat without new evidence	无新证据的重复报告	無新證據的重複報告	新たな根拠のない再報告	새 근거 없는 반복 보고	Repetición sin pruebas nuevas	Répétition sans nouvel élément	Wiederholung ohne neue Belege	Repetição sem novas evidências
Reintroduced after a fix	修复后复发	修復後復發	修正後の再発	수정 후 재발	Reaparición tras corregir	Réapparition après correction	Nach Behebung erneut aufgetreten	Reaparecimento após correção
Retained in summary	摘要保留	摘要保留	要約に継続掲載	요약에 유지	Conservado en el resumen	Maintenu dans le résumé	In Zusammenfassung beibehalten	Mantido no resumo
Channel mirror	跨渠道镜像	跨管道鏡像	別チャネルへの転載	다른 채널로 복제	Copia en otro canal	Copie sur un autre canal	Kopie in anderem Kanal	Cópia em outro canal
Classified publications	发布标注覆盖率	發布標註涵蓋率	公開区分の分類率	게시 분류율	Publicaciones clasificadas	Publications classées	Klassifizierte Veröffentlichungen	Publicações classificadas
Cross-round duplicate rate	跨轮重复率	跨輪重複率	レビュー間の重複率	회차 간 중복률	Duplicados entre rondas	Taux de doublons entre revues	Duplikatquote über Prüfrunden	Taxa de duplicação entre rodadas
Distinct PR heads	不同 PR 提交数	不同 PR 提交數	PR の固有の先頭コミット数	고유 PR 헤드 수	Revisiones distintas de PR	Révisions de PR distinctes	Verschiedene PR-Stände	Revisões distintas de PR
Same-head reports	同一提交的额外报告	同一提交的額外報告	同一コミットの追加レポート	동일 커밋의 추가 보고서	Informes adicionales del mismo commit	Rapports supplémentaires du même commit	Weitere Berichte zum selben Commit	Relatórios adicionais do mesmo commit
Missing snapshots	缺少快照的报告	缺少快照的報告	スナップショットなし	스냅샷 누락	Informes sin instantánea	Rapports sans instantané	Berichte ohne Snapshot	Relatórios sem instantâneo
Same defect	同一缺陷	同一缺陷	同じ不具合	동일한 결함	Mismo defecto	Même défaut	Gleicher Fehler	Mesmo defeito
Different defects	不同缺陷	不同缺陷	別の不具合	다른 결함	Defectos distintos	Défauts distincts	Verschiedene Fehler	Defeitos diferentes
Possible rewrite	可能改写	可能改寫	表現変更の可能性	표현 변경 가능성	Posible reformulación	Reformulation possible	Mögliche Umformulierung	Possível reformulação
Exact match	精确匹配	精確符合	完全一致	정확히 일치	Coincidencia exacta	Correspondance exacte	Exakte Übereinstimmung	Correspondência exata
Moved lines	行号变化	行號變化	行移動	행 이동	Líneas movidas	Lignes déplacées	Verschobene Zeilen	Linhas movidas
Renamed file	文件改名	檔案改名	ファイル名変更	파일 이름 변경	Archivo renombrado	Fichier renommé	Umbenannte Datei	Arquivo renomeado
Maximum specialist roles per batch	每批专项角色上限	每批專項角色上限	バッチごとの専門ロール上限	배치당 최대 전문 역할 수	Máximo de roles especializados por lote	Nombre maximal de rôles spécialisés par lot	Maximale Fachrollen pro Batch	Máximo de funções especializadas por lote
Additional specialist reviews	扩展专项评审	擴充專項評審	追加の専門レビュー	추가 전문 검토	Revisiones especializadas adicionales	Analyses spécialisées supplémentaires	Weitere Fachprüfungen	Revisões especializadas adicionais
Reuse cited lines for verification	复核时复用已引用的源码行	複核時重用已引用的原始碼行	検証時に引用行を再利用	검증 시 인용한 줄 재사용	Reutilizar líneas citadas en la verificación	Réutiliser les lignes citées pour la vérification	Zitierte Zeilen zur Prüfung wiederverwenden	Reutilizar linhas citadas na verificação
Review quality	评审质量	評審品質	レビュー品質	리뷰 품질	Calidad de revisión	Qualité des revues	Reviewqualität	Qualidade da revisão
Export summary	导出汇总	匯出摘要	集計をエクスポート	요약 내보내기	Exportar resumen	Exporter le récapitulatif	Zusammenfassung exportieren	Exportar resumo
Decision coverage	人工裁决覆盖率	人工裁決覆蓋率	判定率	판정 비율	Cobertura de decisiones	Taux de décision	Entscheidungsquote	Cobertura de decisões
Feedback coverage	反馈覆盖率	回饋覆蓋率	フィードバック率	피드백 비율	Cobertura de comentarios	Taux de retour	Feedbackquote	Cobertura de feedback
Review sample audits	评审抽检	評審抽檢	レビュー標本検査	리뷰 표본 검사	Auditoría de revisiones	Audit des revues	Stichprobenprüfung	Auditoria de revisões
Audited runs	已抽检任务	已抽檢任務	検査済みの実行	검사한 실행	Ejecuciones auditadas	Exécutions auditées	Geprüfte Läufe	Execuções auditadas
Sample recall	样本召回率	樣本召回率	標本の再現率	표본 재현율	Exhaustividad de la muestra	Rappel de l’échantillon	Recall der Stichprobe	Revocação da amostra
False positive share	误报占比	誤報占比	誤検出の割合	오탐 비율	Proporción de falsos positivos	Part de faux positifs	Anteil der Fehlmeldungen	Proporção de falsos positivos
Verified misses	核实漏报	核實漏報	確認済みの見逃し	확인된 누락	Omisiones verificadas	Omissions vérifiées	Bestätigte Auslassungen	Omissões verificadas
Reported findings	报告发现数	報告發現數	報告件数	보고 건수	Hallazgos informados	Constats signalés	Gemeldete Befunde	Achados relatados
Withdraw audit	撤回抽检	撤回抽檢	検査を撤回	검사 철회	Retirar auditoría	Retirer l’audit	Prüfung zurückziehen	Retirar auditoria
Latest 100 completed reviews only	仅显示最近 100 条已完成评审	僅顯示最近 100 條已完成評審	最新の完了レビュー100件のみ	최근 완료된 검토 100개만 표시	Últimas 100 revisiones completadas	100 dernières revues terminées	Nur die letzten 100 abgeschlossenen Reviews	Últimas 100 revisões concluídas
Check the change for missed defects, even when the report is empty. Count each defect once.	即使报告为空，也请核对变更中的漏报。每个缺陷只计一次。	即使報告為空，也請核對變更中的漏報。每個缺陷只計一次。	報告が空でも変更の見逃しを確認し、各不具合を一度だけ数えてください。	보고서가 비어 있어도 변경 사항의 누락을 확인하고 각 결함은 한 번만 세세요.	Revise las omisiones incluso sin hallazgos. Cuente cada defecto una vez.	Vérifiez les omissions même si le rapport est vide. Comptez chaque défaut une seule fois.	Auch leere Berichte auf übersehene Fehler prüfen. Jeden Fehler nur einmal zählen.	Confira omissões mesmo se o relatório estiver vazio. Conte cada defeito uma vez.
Confirmed defect	确认缺陷	確認缺陷	確認済みの不具合	확인된 결함	Defecto confirmado	Défaut confirmé	Bestätigter Fehler	Defeito confirmado
False positive	误报	誤報	誤検出	오탐	Falso positivo	Faux positif	Fehlalarm	Falso positivo
By design	符合设计	符合設計	仕様通り	의도된 동작	Según diseño	Conforme à la conception	Beabsichtigt	Conforme projetado
Accepted risk	已接受风险	已接受風險	受容済みリスク	수용한 위험	Riesgo aceptado	Risque accepté	Akzeptiertes Risiko	Risco aceito
Undecided	暂无法判断	暫無法判斷	未決定	미결정	Sin decidir	Indéterminé	Unentschieden	Indefinido
Supported fix	建议可用	建議可用	有効な修正	유효한 수정	Corrección válida	Correction valide	Geeignete Korrektur	Correção válida
Harmful fix	有害建议	有害建議	有害な修正	유해한 수정	Corrección perjudicial	Correction nuisible	Schädliche Korrektur	Correção prejudicial
Unverified fix	建议未核实	建議未核實	未検証の修正	미검증 수정	Corrección sin verificar	Correction non vérifiée	Ungeprüfte Korrektur	Correção não verificada
Reported fixed	反馈已修复	回報已修復	修正報告あり	수정 보고	Corrección reportada	Correction signalée	Als behoben gemeldet	Correção relatada
Reported miss	反馈漏报	回報漏報	見逃し報告	누락 보고	Omisión reportada	Omission signalée	Auslassung gemeldet	Omissão relatada
Needs review	需复核	需複核	要確認	검토 필요	Requiere revisión	À vérifier	Prüfung nötig	Revisão necessária
Disputed	存在争议	有爭議	意見の相違	의견 불일치	En disputa	Contesté	Strittig	Em disputa
Defect verdict	缺陷裁决	缺陷裁決	不具合の判定	결함 판정	Decisión sobre defecto	Décision sur le défaut	Fehlerbewertung	Decisão sobre defeito
Fix verdict	修复建议裁决	修復建議裁決	修正の判定	수정 판정	Decisión sobre corrección	Décision sur la correction	Korrekturbewertung	Decisão sobre correção
Withdraw verdict	撤销裁决	撤銷裁決	判定を撤回	판정 철회	Retirar decisión	Retirer la décision	Entscheidung widerrufen	Retirar decisão
Manual decision	人工裁决	人工裁決	手動判定	수동 판정	Decisión manual	Décision manuelle	Manuelle Entscheidung	Decisão manual
Feedback	开发者反馈	開發者回饋	フィードバック	피드백	Comentarios	Avis	Feedback	Feedback
Shadow jobs	影子作业	影子作業	シャドージョブ	섀도 작업	Trabajos en sombra	Tâches en parallèle	Schattenaufträge	Tarefas em paralelo
Unknown cost	费用未知	費用未知	費用不明	비용 미상	Coste desconocido	Coût inconnu	Kosten unbekannt	Custo desconhecido
Refuted by verifier	复核证伪	複核證偽	反証済み	반증됨	Refutado	Réfuté	Widerlegt	Refutado
Specialist confirmations	专项核验确认	專項核驗確認	専門検証で確認	전문 검증 확인	Confirmaciones especializadas	Confirmations spécialisées	Fachlich bestätigt	Confirmações especializadas
Partial checks	部分覆盖	部分覆蓋	一部確認	부분 확인	Revisión parcial	Contrôles partiels	Teilprüfungen	Verificações parciais
CI failed	CI 检查失败	CI 檢查失敗	CI 失敗	CI 실패	CI fallida	Échec CI	CI fehlgeschlagen	Falha na CI
Reported CI checks passed	已上报的 CI 检查通过	已回報的 CI 檢查通過	報告された CI 検査に合格	보고된 CI 검사 통과	Comprobaciones de CI informadas superadas	Contrôles CI signalés réussis	Gemeldete CI-Prüfungen bestanden	Verificações de CI informadas aprovadas
CI pending or skipped	CI 等待中或已跳过	CI 等待中或已略過	CI 保留またはスキップ	CI 대기 또는 건너뜀	CI pendiente u omitida	CI en attente ou ignorée	CI ausstehend oder übersprungen	CI pendente ou ignorada
CI unavailable	CI 结果不可用	CI 結果不可用	CI 結果なし	CI 결과 없음	CI no disponible	CI indisponible	CI nicht verfügbar	CI indisponível
Check specialist coverage	请核对专项检查的覆盖范围	請核對專項檢查的涵蓋範圍	専門検証の範囲を確認	전문 검토 범위 확인	Revisar cobertura especializada	Vérifier la couverture spécialisée	Umfang der Fachprüfung prüfen	Verifique a cobertura especializada
Similar finding on three heads. Recheck the design.	连续三个提交版本出现相似问题，请复查设计。	連續三個提交版本出現相似問題，請複查設計。	3 版連続で類似の指摘があります。設計を再確認してください。	세 버전 연속 유사한 문제가 있습니다. 설계를 확인하세요.	Hallazgo similar en tres versiones. Revisar el diseño.	Constat similaire sur trois versions. Revoir la conception.	Ähnlicher Befund in drei Versionen. Entwurf prüfen.	Problema semelhante em três versões. Revise o projeto.
Daily trend (UTC)	每日趋势（UTC）	每日趨勢（UTC）	日別推移（UTC）	일별 추세 (UTC)	Tendencia diaria (UTC)	Tendance quotidienne (UTC)	Tagesverlauf (UTC)	Tendência diária (UTC)
Showing the latest 100 reports	仅显示最近 100 份报告	僅顯示最近 100 份報告	最新100件のみ表示	최근 보고서 100개만 표시	Últimos 100 informes	100 derniers rapports	Letzte 100 Berichte	Últimos 100 relatórios
Review changed. Refresh before saving.	评审记录已变化，请刷新后再保存。	評審記錄已變更，請重新整理後再儲存。	更新してから保存してください。	새로 고친 후 저장하세요.	Actualice antes de guardar.	Actualisez avant d’enregistrer.	Vor dem Speichern aktualisieren.	Atualize antes de salvar.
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
Overall estimate withheld: {count} sampled outcomes are unknown. The interval includes their possible outcomes.	总体估算暂未公布：{count} 个抽样结果未知；区间包含这些未知结果的所有可能取值。	總體估算暫未公布：{count} 個抽樣結果未知；區間包含這些未知結果的所有可能取值。	全体の推定は保留中です。{count} 件のサンプル結果が不明で、区間にはその可能な結果が含まれます。	전체 추정이 보류되었습니다. 샘플 결과 {count}개가 알 수 없으며 해당 가능한 결과가 구간에 포함됩니다.	Estimación global retenida: hay {count} resultados de muestra desconocidos; el intervalo incluye sus posibles resultados.	Estimation globale suspendue : {count} résultats échantillonnés sont inconnus ; l’intervalle inclut leurs résultats possibles.	Gesamtschätzung zurückgehalten: {count} Stichprobenergebnisse sind unbekannt; das Intervall enthält ihre möglichen Ergebnisse.	Estimativa geral retida: {count} resultados amostrados são desconhecidos; o intervalo inclui seus possíveis resultados.
Overall estimate withheld: sampling coverage or effective sample size is below the required threshold.	总体估算暂未公布：抽样覆盖或有效样本量低于所需门槛。	總體估算暫未公布：抽樣覆蓋或有效樣本量低於所需門檻。	全体の推定は保留中です。サンプリング範囲または有効サンプル数が必要なしきい値を下回っています。	전체 추정이 보류되었습니다. 샘플링 범위 또는 유효 표본 크기가 필요 임계값보다 낮습니다.	Estimación global retenida: la cobertura de muestreo o el tamaño efectivo de la muestra está por debajo del umbral requerido.	Estimation globale suspendue : la couverture d’échantillonnage ou la taille effective de l’échantillon est inférieure au seuil requis.	Gesamtschätzung zurückgehalten: Stichprobenabdeckung oder effektive Stichprobengröße liegt unter dem erforderlichen Schwellenwert.	Estimativa geral retida: a cobertura da amostragem ou o tamanho efetivo da amostra está abaixo do limite exigido.
Estimates compare the initial route with the automated reference assessment.	估算基于初始选路与自动参考评估的对比。	估算根據初始路由與自動參考評估的比較。	初回のルートと自動参照評価を比較して推定します。	초기 경로와 자동 참조 평가를 비교하여 추정합니다.	La estimación compara la ruta inicial con la evaluación automatizada de referencia.	L’estimation compare le routage initial à l’évaluation de référence automatisée.	Die Schätzung vergleicht die ursprüngliche Route mit der automatisierten Referenzbewertung.	A estimativa compara a rota inicial com a avaliação automatizada de referência.
Strategy	策略	策略	戦略	전략	Estrategia	Stratégie	Strategie	Estratégia
Count	数量	數量	件数	수	Cantidad	Nombre	Anzahl	Quantidade
Task planning	任务规划	任務規劃	タスク計画	작업 계획	Planificación de tareas	Planification des tâches	Aufgabenplanung	Planejamento de tarefas
Review routing	评审选路	審查路由	レビュールーティング	검토 라우팅	Enrutamiento de revisiones	Routage des revues	Prüfungsrouting	Roteamento de revisões
Unrecorded	未记录	未記錄	記録なし	기록 없음	Sin registrar	Non enregistré	Nicht erfasst	Sem registro
Estimated misrouting	估算误派率	估計誤派率	誤ルーティング率の推定	라우팅 오류율 추정치	Tasa estimada de enrutamiento incorrecto	Taux estimé d’erreurs de routage	Geschätzte Fehlrouting-Quote	Taxa estimada de roteamento incorreto
95% sampling / partial-identification interval	95% 抽样／部分识别区间	95% 抽樣／部分識別區間	95% サンプリング／部分識別区間	95% 샘플링/부분 식별 구간	Intervalo de muestreo / identificación parcial del 95 %	Intervalle d’échantillonnage / d’identification partielle à 95 %	95-%-Stichproben- / Partialidentifikationsintervall	Intervalo de amostragem / identificação parcial de 95%
Eligible decisions	符合评估条件的决策	符合評估條件的決策	評価対象の判断	평가 대상 결정	Decisiones aptas	Décisions admissibles	Auswertbare Entscheidungen	Decisões aptas
Sampled decisions	已抽样的决策	已抽樣的決策	サンプリングした判断	표본으로 추출한 결정	Decisiones muestreadas	Décisions échantillonnées	Entscheidungen in der Stichprobe	Decisões amostradas
Decisive assessments	有明确结论的评估	有明確結論的評估	判定が確定した評価	결론이 명확한 평가	Evaluaciones concluyentes	Évaluations concluantes	Eindeutige Bewertungen	Avaliações conclusivas
Unknown sample outcomes	结果未知的样本	結果未知的樣本	結果不明のサンプル	결과를 알 수 없는 표본	Muestras con resultado desconocido	Échantillons au résultat inconnu	Stichproben mit unbekanntem Ergebnis	Amostras com resultado desconhecido
Effective simple samples / required	简单档有效样本量 / 门槛	簡單檔有效樣本量 / 門檻	シンプル階層の有効サンプル数 / 必要数	단순 단계 유효 표본 수 / 필요 수	Muestras simples efectivas / requeridas	Échantillons simples effectifs / requis	Effektive einfache Stichproben / erforderlich	Amostras simples efetivas / necessárias
Effective complex samples / required	复杂档有效样本量 / 门槛	複雜檔有效樣本量 / 門檻	複雑階層の有効サンプル数 / 必要数	복잡 단계 유효 표본 수 / 필요 수	Muestras complejas efectivas / requeridas	Échantillons complexes effectifs / requis	Effektive komplexe Stichproben / erforderlich	Amostras complexas efetivas / necessárias
Unsupported replay	无法安全回放	無法安全回放	再実行不可	재생 불가	Reproducción no admitida	Relecture non prise en charge	Wiedergabe nicht unterstützt	Reprodução indisponível
Unknown outcomes by reason	未知结果原因分布	未知結果原因分布	不明結果の理由別内訳	알 수 없는 결과의 이유별 분포	Resultados desconocidos por motivo	Résultats inconnus par motif	Unbekannte Ergebnisse nach Grund	Resultados desconhecidos por motivo
Decisions with incomplete classifier input	分类输入不完整的决策	分類輸入不完整的決策	分類入力が不完全な決定	분류 입력이 불완전한 결정	Decisiones con entrada de clasificación incompleta	Décisions avec une entrée de classification incomplète	Entscheidungen mit unvollständiger Klassifizierungseingabe	Decisões com entrada de classificação incompleta
Classifier input omissions by reason	分类输入缺失原因	分類輸入缺失原因	分類入力の欠落理由	분류 입력 누락 사유	Motivos de omisión en la entrada de clasificación	Motifs d’omission dans l’entrée de classification	Gründe für fehlende Klassifizierungseingaben	Motivos de omissão na entrada de classificação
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
Snapshot expiry	快照过期	快照過期	スナップショットの期限切れ	스냅샷 만료	Caducidad de instantáneas	Expiration des instantanés	Snapshot-Ablauf	Expiração de instantâneos
TTL miss rate	TTL 过期未命中率	TTL 到期未命中率	TTL 期限切れミス率	TTL 만료 실패율	Fallos por TTL	Taux d’échecs TTL	TTL-Fehlerrate	Taxa de falhas por TTL
TTL misses	过期未命中 / 已测查找	過期未命中 / 已測查找	TTL 切れ / 計測済み検索	TTL 만료 / 측정된 조회	Caducadas / medidas	Expirées / mesurées	Abgelaufen / gemessen	Expiradas / medidas
Expired snapshots	已过期快照	已過期快照	期限切れスナップショット	만료된 스냅샷	Instantáneas caducadas	Instantanés expirés	Abgelaufene Snapshots	Instantâneos expirados
No matching snapshot	无匹配快照	無符合的快照	該当するスナップショットなし	일치하는 스냅샷 없음	Sin instantánea coincidente	Aucun instantané correspondant	Kein passender Snapshot	Sem instantâneo correspondente
Incompatible scope	范围不兼容	範圍不相容	範囲が非互換	범위 불일치	Ámbito incompatible	Portée incompatible	Inkompatibler Bereich	Escopo incompatível
Snapshot check failed	快照校验失败	快照驗證失敗	検証失敗	스냅샷 검사 실패	Validación fallida	Échec de validation	Snapshot-Prüfung fehlgeschlagen	Falha na verificação
Retention removals	保留策略清理数	保留原則清理數	保持ポリシーによる削除	보존 정책 삭제	Borradas por retención	Suppressions par rétention	Löschungen nach Richtlinie	Remoções por retenção
Cross-revision indexing	跨版本增量索引	跨版本增量索引	リビジョン間の増分索引	버전 간 증분 색인	Índice entre versiones	Indexation entre versions	Versionsübergreifender Index	Índice entre versões
Incremental builds published	增量构建发布数	增量建置發佈數	公開された増分ビルド	게시된 증분 빌드	Incrementales publicadas	Incrémentales publiées	Veröffentlichte inkrementelle Builds	Incrementais publicadas
Initial full builds	初次全量构建	初次完整建置	初回フルビルド	초기 전체 빌드	Compilaciones completas iniciales	Constructions complètes initiales	Erste vollständige Builds	Compilações completas iniciais
Unsupported / unavailable	不支持 · 不可用	不支援 · 無法使用	非対応 · 利用不可	미지원 · 사용 불가	Sin soporte · no disponible	Non pris en charge · indisponible	Nicht unterstützt · nicht verfügbar	Sem suporte · indisponível
Cancelled builds	已取消构建	已取消建置	キャンセルしたビルド	취소된 빌드	Compilaciones canceladas	Constructions annulées	Abgebrochene Builds	Compilações canceladas
Failed full builds	全量构建失败	完整建置失敗	フルビルド失敗	전체 빌드 실패	Compilaciones completas fallidas	Échecs de construction complète	Fehlgeschlagene vollständige Builds	Compilações completas com falha
Incremental p50 / p95 (bucket upper bounds)	增量构建 p50 / p95（桶上界）	增量建置 p50 / p95（桶上界）	増分 p50 / p95（上限）	증분 p50 / p95 (상한)	Incremental p50 / p95 (límites)	Incrémental p50 / p95 (bornes)	Inkrementell p50 / p95 (Obergrenzen)	Incremental p50 / p95 (limites)
Initial build p50 / p95 (bucket upper bounds)	初次构建 p50 / p95（桶上界）	初次建置 p50 / p95（桶上界）	初回 p50 / p95（上限）	초기 p50 / p95 (상한)	Inicial p50 / p95 (límites)	Initial p50 / p95 (bornes)	Erstaufbau p50 / p95 (Obergrenzen)	Inicial p50 / p95 (limites)
Specialist timeout (seconds)	专项请求超时（秒）	專項請求逾時（秒）	専門レビューの制限時間（秒）	전문 검토 제한 시간(초)	Tiempo de especialista (s)	Délai spécialiste (s)	Zeitlimit für Spezialisten (s)	Tempo do especialista (s)
Specialist attempts including first	专项最多尝试次数（含首次）	專項嘗試次數（含首次）	専門レビューの最大試行回数（初回含む）	전문 검토 시도 횟수(최초 포함)	Intentos del especialista (incluido el primero)	Tentatives du spécialiste (première incluse)	Versuche inklusive Erstversuch	Tentativas do especialista (incluindo a primeira)
Independent AI audit	独立 AI 盲审	獨立 AI 盲審	独立した AI ブラインドレビュー	독립 AI 블라인드 검토	Auditoría ciega de IA	Audit IA indépendant à l’aveugle	Unabhängige KI-Blindprüfung	Auditoria cega por IA
AI audit sampling rate	AI 盲审抽样率	AI 盲審抽樣率	AI 監査の抽出率	AI 표본 비율	Tasa de muestreo de IA	Taux d’échantillonnage IA	KI-Stichprobenrate	Taxa de amostragem de IA
Daily AI audit budget (USD)	AI 盲审每日预算（美元）	AI 盲審每日預算（美元）	AI 監査の日次予算（USD）	AI 일일 예산(USD)	Presupuesto diario de IA (USD)	Budget IA quotidien (USD)	KI-Tagesbudget (USD)	Orçamento diário de IA (USD)
Sampled runs	入样评审	入樣評審	抽出したレビュー	표본 검토	Revisiones muestreadas	Revues échantillonnées	Stichproben	Revisões amostradas
Additional AI findings	盲审新增位置线索	盲審新增位置線索	AI が追加で指摘した箇所	AI가 추가로 지적한 위치	Nuevas ubicaciones de IA	Nouveaux emplacements IA	Neue KI-Hinweise	Novos locais apontados pela IA
New locations are leads for optional human review. Only human audits affect precision and recall.	新增位置仅供人工自愿复核。只有人工抽检计入精确率和召回率。	新增位置僅供自願複核。只有人工抽檢計入精確率及召回率。	新規箇所の目視確認は任意です。精度と再現率には人手の監査のみを使用します。	새 위치는 선택적으로 확인하세요. 정밀도와 재현율에는 사람의 검토만 반영됩니다.	La revisión humana es opcional. Solo esta cuenta para la precisión y la exhaustividad.	La vérification humaine est facultative. Elle seule compte pour la précision et le rappel.	Die manuelle Prüfung ist freiwillig. Nur sie zählt für Präzision und Recall.	A revisão humana é opcional. Só ela conta para precisão e revocação.
Unknown	未知	未知	不明	알 수 없음	Desconocido	Inconnu	Unbekannt	Desconhecido
USD	美元	美元	米ドル	미국 달러	USD	USD	USD	USD
Adaptive full builds	自适应选择全量构建	自適應選擇完整建置	自動選択した全体構築	자동 선택 전체 빌드	Indexaciones completas adaptativas	Indexations complètes adaptatives	Adaptiver Vollaufbau	Indexações completas adaptativas
Full strategy p50 / p95 (bucket upper bounds)	全量对照及自适应全量 p50 / p95（分桶上界）	完整對照與自適應完整建置 p50 / p95（分桶上界）	全体構築 p50 / p95（区間上限）	전체 빌드 p50 / p95 (구간 상한)	Estrategia completa p50 / p95 (límite superior)	Construction complète p50 / p95 (borne supérieure)	Vollaufbau p50 / p95 (Obergrenzen)	Estratégia completa p50 / p95 (limite superior)
Full control builds	全量对照构建	完整對照建置	比較用の全体構築	비교용 전체 빌드	Indexaciones completas de control	Indexations complètes témoins	Vollaufbau zum Vergleich	Indexações completas de controle
AI audit model group	AI 盲审模型链	AI 盲審模型鏈	AI 監査モデルグループ	AI 감사 모델 그룹	Grupo de modelos de auditoría de IA	Groupe de modèles d’audit IA	Modellgruppe für KI-Audit	Grupo de modelos de auditoria de IA
Inherit primary review model group	继承主审最终模型链	繼承主審最終模型鏈	主レビューのモデルグループを継承	주 검토 모델 그룹 상속	Heredar el grupo de revisión principal	Hériter du groupe de revue principale	Modellgruppe der Hauptprüfung übernehmen	Herdar grupo da revisão principal
Incremental fallback rate	增量回退率	增量回退率	増分処理のフォールバック率	증분 대체율	Tasa de retorno al índice completo	Taux de repli sur l’index complet	Rückfallrate auf Vollaufbau	Taxa de retorno ao índice completo
Patch rows	补丁行数	修補程式行數	パッチ行数	패치 행 수	Líneas del parche	Lignes du correctif	Patch-Zeilen	Linhas do patch
Queue to first request	入队至首个请求	入列至首次請求	待機から初回要求まで	대기부터 첫 요청까지	Cola a primera solicitud	Attente avant la première requête	Wartezeit vor erster Anfrage	Fila até a primeira solicitação
Dispatch / headers / first byte / total	发送前 / 响应头 / 首字节 / 总耗时	送出前 / 回應標頭 / 首位元組 / 總耗時	送信前 / ヘッダー / 初回バイト / 合計	전송 전 / 헤더 / 첫 바이트 / 전체	Envío / cabeceras / primer byte / total	Envoi / en-têtes / premier octet / total	Versand / Header / erstes Byte / gesamt	Envio / cabeçalhos / primeiro byte / total
Reasoning / output tokens	推理 / 输出 Token	推理 / 輸出 Token	推論 / 出力トークン	추론 / 출력 토큰	Tokens de razonamiento / salida	Jetons de raisonnement / sortie	Denk- / Ausgabetoken	Tokens de raciocínio / saída
Image in card	图片已嵌入卡片	圖片已嵌入卡片	カード内画像	카드 내 이미지	Imagen en tarjeta	Image dans la carte	Bild in Karte	Imagem no cartão
Image sent separately	图片已单独发送	圖片已單獨傳送	画像を別送	이미지 별도 전송	Imagen enviada aparte	Image envoyée séparément	Bild separat gesendet	Imagem enviada separadamente
ASCII converted to card image	ASCII 已转为卡片图片	ASCII 已轉為卡片圖片	ASCII をカード画像に変換	ASCII 카드 이미지 변환	ASCII a imagen de tarjeta	ASCII en image de carte	ASCII als Kartenbild	ASCII em imagem no cartão
ASCII sent as image	ASCII 已转为单独图片	ASCII 已轉為單獨圖片	ASCII を画像で別送	ASCII 이미지 별도 전송	ASCII enviado como imagen	ASCII envoyé en image	ASCII als Bild gesendet	ASCII enviado como imagem
Omitted in linked summary	链接摘要省略图片	連結摘要省略圖片	リンク要約で省略	링크 요약에서 생략	Omitida en resumen con enlace	Omise dans le résumé lié	In Kurzfassung ausgelassen	Omitida no resumo com link
Text-only channel	渠道仅支持文本	頻道僅支援文字	テキストのみ	텍스트 전용 채널	Canal de solo texto	Canal texte uniquement	Nur Text	Canal só de texto
No diagram detected	未识别到图源	未識別到圖源	図のソースなし	다이어그램 없음	Sin diagrama	Aucun diagramme détecté	Kein Diagramm erkannt	Nenhum diagrama
Diagram exceeds size limits	图源大小或节点、连线数量超限	圖源大小或節點、連線數量超限	図のサイズまたは要素数が上限を超過	다이어그램 크기 또는 요소 수 초과	Diagrama demasiado grande	Diagramme trop volumineux	Diagramm zu groß	Diagrama excede os limites
Diagram label too long	图表标签过长	圖表標籤過長	図のラベルが長すぎます	다이어그램 레이블이 너무 길어요	Etiqueta de diagrama demasiado larga	Libellé du diagramme trop long	Diagrammbeschriftung zu lang	Rótulo do diagrama muito longo
Unsupported diagram label characters	图表标签含不支持的字符	圖表標籤含不支援的字元	図のラベルに未対応の文字	지원하지 않는 레이블 문자	Caracteres de etiqueta no admitidos	Caractères du libellé non pris en charge	Nicht unterstützte Zeichen in der Beschriftung	Caracteres não suportados no rótulo
Unsupported diagram syntax	图表语法不支持	圖表語法不支援	未対応の図の構文	지원하지 않는 구문	Sintaxis no compatible	Syntaxe non prise en charge	Syntax nicht unterstützt	Sintaxe incompatível
Unsupported layout or script	布局或文字不支持	版面或文字不支援	未対応の配置または文字	지원하지 않는 배치 또는 문자	Diseño o escritura no compatible	Disposition ou écriture non prise en charge	Layout oder Schrift nicht unterstützt	Layout ou escrita incompatível
Image rendering failed	图片渲染失败	圖片算繪失敗	画像生成失敗	이미지 렌더링 실패	Falló la generación de imagen	Échec du rendu	Bildrendering fehlgeschlagen	Falha ao renderizar
Image upload rejected	图片上传被拒	圖片上傳遭拒	画像アップロード拒否	이미지 업로드 거부	Carga rechazada	Envoi d’image refusé	Bildupload abgelehnt	Upload de imagem recusado
Image upload unconfirmed	图片上传结果未知	圖片上傳結果未知	画像アップロード未確認	이미지 업로드 미확인	Carga sin confirmar	Envoi d’image non confirmé	Bildupload unbestätigt	Upload sem confirmação
Image message rejected	图片消息被拒	圖片訊息遭拒	画像メッセージ拒否	이미지 메시지 거부	Mensaje de imagen rechazado	Message image refusé	Bildnachricht abgelehnt	Mensagem de imagem recusada
Channel delivery	渠道交付	頻道交付	チャネル配信	채널 전달	Entrega por canal	Livraison par canal	Kanalzustellung	Entrega por canal
New evidence after closure	证据不足关闭后新增样本	證據不足結案後新增樣本	証拠不足の終了後に新規事例	근거 부족 종료 후 새 사례	Nueva muestra tras cierre sin pruebas	Nouvel exemple après clôture faute de preuve	Neue Stichprobe nach Schließung ohne Beleg	Nova amostra após encerramento sem evidências
Recurrence in verified scope	已验证范围内复发	已驗證範圍內復發	検証範囲内の再発	검증 범위 내 재발	Reaparición en alcance verificado	Récidive dans le périmètre vérifié	Erneut im geprüften Bereich	Recorrência no escopo verificado
Unclassified reopening	复开原因未分类	重開原因未分類	再開理由未分類	재개 사유 미분류	Reapertura sin clasificar	Réouverture non classée	Unkategorisierte Wiedereröffnung	Reabertura não classificada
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
Query error rate	查询错误率	查詢錯誤率	検索エラー率	검색 오류율	Tasa de errores de búsqueda	Taux d’erreurs de recherche	Suchfehlerrate	Taxa de erros de consulta
Same revision available	同版本快照存在率	同版本快照存在率	同一リビジョンの割合	동일 버전 비율	Misma revisión disponible	Même révision disponible	Gleiche Revision vorhanden	Mesma revisão disponível
Search failure reasons	查询失败原因	查詢失敗原因	検索失敗の原因	검색 실패 원인	Motivos de fallo de búsqueda	Causes des échecs de recherche	Suchfehlerursachen	Motivos de falha da pesquisa
Retry outcomes	回退前后结果	回退前後結果	再試行の結果	재시도 결과	Resultados de reintentos	Résultats des nouvelles tentatives	Wiederholungsergebnisse	Resultados de novas tentativas
Search intent and outcome	查询意图和结果	查詢意圖和結果	検索意図と結果	검색 의도 및 결과	Intención y resultado de búsqueda	Intention et résultat de recherche	Suchabsicht und Ergebnis	Intenção e resultado de pesquisa
Isolation unavailable	隔离探测失败	隔離探測失敗	隔離不可	격리 불가	Aislamiento no disponible	Isolation indisponible	Isolation nicht verfügbar	Isolamento indisponível
First search matches	首次匹配率	首次相符率	初回一致率	첫 검색 일치율	Aciertos iniciales	Succès initial	Ersttrefferquote	Acertos iniciais
Recovered by retry	补查找回率	補查找回率	再検索の成功率	재검색 성공률	Recuperación al reintentar	Succès après relance	Treffer nach erneutem Versuch	Recuperação na nova busca
Later source reads	命中后补读对应行	命中後補讀對應行	一致行の再読込	일치 행 후속 읽기	Lecturas de líneas coincidentes	Relecture des lignes trouvées	Nachgelesene Treffer	Releituras das linhas encontradas
Cited after reading	补读并引用对应行 / 已追踪命中	補讀並引用對應行 / 已追蹤命中	再読後の引用 / 追跡対象	읽은 뒤 인용 / 추적된 검색	Citas tras lectura / aciertos rastreados	Citations après lecture / succès suivis	Zitiert nach Lesen / erfasste Treffer	Citações após leitura / acertos rastreados
Measured responses	已测量的搜索返回	已測量的搜尋回應	測定済み応答	측정된 응답	Respuestas medidas	Réponses mesurées	Gemessene Antworten	Respostas medidas
Returned text	返回文本	傳回文字	返されたテキスト	반환된 텍스트	Texto devuelto	Texte renvoyé	Zurückgegebener Text	Texto retornado
Estimated search tokens	搜索返回 Token 估算	搜尋回應 Token 估算	検索結果の推定トークン	검색 결과 예상 토큰	Tokens estimados de resultados	Tokens estimés des résultats	Geschätzte Ergebnistokens	Tokens estimados dos resultados
Truncated by rows / bytes	截断次数（行数 / 字节）	截斷次數（行數 / 位元組）	打切り（行数 / バイト）	잘림 (행 / 바이트)	Recortes por filas / bytes	Troncatures par lignes / octets	Gekürzt nach Zeilen / Bytes	Cortes por linhas / bytes
Bypasses by reason	索引旁路原因	索引略過原因	索引の回避理由	색인 우회 사유	Motivos de omisión del índice	Motifs de contournement	Gründe für Indexumgehung	Motivos para ignorar o índice
All models	全部模型	所有模型	すべてのモデル	모든 모델	Todos los modelos	Tous les modèles	Alle Modelle	Todos os modelos
Sample precision	抽检准确率	抽檢準確率	標本適合率	표본 정밀도	Precisión muestral	Précision de l’échantillon	Präzision der Stichprobe	Precisão da amostra
Confirmed / (confirmed + false positives)	确认缺陷 /（确认缺陷 + 误报）	確認缺陷 /（確認缺陷 + 誤報）	確認済み /（確認済み + 誤検知）	확인 / (확인 + 오탐)	Confirmados / (confirmados + falsos positivos)	Confirmés / (confirmés + faux positifs)	Bestätigt / (bestätigt + Fehlalarme)	Confirmados / (confirmados + falsos positivos)
Miss rate	漏报率	漏報率	見逃し率	미탐률	Tasa de omisiones	Taux de défauts manqués	Übersehensrate	Taxa de omissões
Missed / (confirmed + missed)	漏报 /（确认缺陷 + 漏报）	漏報 /（確認缺陷 + 漏報）	見逃し /（確認済み + 見逃し）	미탐 / (확인 + 미탐)	Omitidos / (confirmados + omitidos)	Manqués / (confirmés + manqués)	Übersehen / (bestätigt + übersehen)	Omitidos / (confirmados + omitidos)
Inspect these runs separately. Failed reviews are excluded from recall.	请单独排查这些运行，失败评审不计入召回率。	請個別檢查這些執行，失敗的評審不計入召回率。	失敗した実行は別途調べてください。再現率から除外されます。	실패한 실행은 별도로 조사하세요. 재현율에서 제외됩니다.	Revise estos fallos aparte. Se excluyen de la exhaustividad.	Vérifiez ces échecs séparément. Ils sont exclus du rappel.	Fehler getrennt prüfen. Sie zählen nicht zum Recall.	Verifique as falhas à parte. São excluídas da revocação.
Small sample. Compare only similar changes and sampling rules.	样本较少。仅在变更类型和抽样方法相近时比较。	樣本較少。僅在變更類型和抽樣方法相近時比較。	標本が少ないため、同種の変更と抽出条件でのみ比較してください。	표본이 적습니다. 유사한 변경과 추출 기준끼리 비교하세요.	Muestra pequeña. Compare cambios y muestreos similares.	Petit échantillon. Comparez des changements et tirages similaires.	Kleine Stichprobe. Nur ähnliche Änderungen und Auswahlregeln vergleichen.	Amostra pequena. Compare alterações e amostragens semelhantes.
Risk flagged for specialist review	高风险（已触发专项）	高風險（已觸發專項）	高リスク（専門審査対象）	고위험 (전문 검토 대상)	Riesgo con revisión especializada	Risque soumis à expertise	Risiko mit Fachprüfung	Risco com revisão especializada
Dry run	试运行	試執行	試行	모의 실행	Simulación	Simulation	Probelauf	Simulação
Cancelled	已取消	已取消	キャンセル済み	취소됨	Cancelada	Annulé	Abgebrochen	Cancelado
Executed roles	已执行角色	已執行角色	実行済みロール	실행한 역할	Roles ejecutados	Rôles exécutés	Ausgeführte Rollen	Funções executadas
Valid checks	有效检查	有效檢查	有効な検査	유효한 검사	Comprobaciones válidas	Vérifications valides	Gültige Prüfungen	Verificações válidas
Uncovered roles	未覆盖角色	未涵蓋角色	未対応の役割	미검사 역할	Roles sin cubrir	Rôles non couverts	Nicht abgedeckte Rollen	Funções não cobertas
Insufficient budget	预算不足	預算不足	予算不足	예산 부족	Presupuesto insuficiente	Budget insuffisant	Budget unzureichend	Orçamento insuficiente
Duplicate candidates	重复候选	重複候選	重複候補	중복 후보	Candidatos duplicados	Candidats en double	Doppelte Kandidaten	Candidatos duplicados
Verification requests	复核请求	複核請求	検証リクエスト	재검증 요청	Solicitudes de verificación	Demandes de vérification	Verifikationsanfragen	Pedidos de verificação
Most requests first	按请求数降序	依請求數遞減	リクエスト数順	요청 수 내림차순	Más solicitudes primero	Plus de requêtes d’abord	Meiste Anfragen zuerst	Mais requisições primeiro
Runs with assignments	分配专项的运行占比	分配專項的執行比例	専門担当を割り当てた実行の割合	전문 역할이 할당된 실행 비율	Ejecuciones con asignaciones	Exécutions avec attribution	Läufe mit Zuweisungen	Execuções com atribuições
Executed / assigned roles	已执行 / 已分配角色	已執行 / 已分配角色	実行 / 割り当て	실행 / 할당 역할	Roles ejecutados / asignados	Rôles exécutés / attribués	Ausgeführt / zugewiesen	Funções executadas / atribuídas
Uncached input	未缓存输入	未快取輸入	非キャッシュ入力	비캐시 입력	Entrada sin caché	Entrée hors cache	Ungecachte Eingabe	Entrada sem cache
Timeouts	超时	逾時	タイムアウト	시간 초과	Tiempos de espera agotados	Délais dépassés	Zeitüberschreitungen	Tempo esgotado
Clean reviews without publication	其中零发现未发布	其中零發現未發佈	うち指摘なしで未公開	발견 없이 미게시	Sin hallazgos ni publicación	Dont revues sans constat ni publication	Davon ohne Befund und Veröffentlichung	Sem achados e sem publicação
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
Daily shadow budget (USD; 0 disables background comparisons)	影子对照日预算（美元；0 禁用后台对照）	影子對照日預算（美元；0 禁用背景對照）	シャドー比較の日次予算（USD、0でバックグラウンド比較を無効化）	섀도 비교 일일 예산 (USD, 0이면 백그라운드 비교 비활성화)	Presupuesto diario de comparaciones (USD; 0 desactiva las comparaciones en segundo plano)	Budget quotidien des comparaisons (USD ; 0 désactive les comparaisons en arrière-plan)	Tagesbudget für Vergleichsläufe (USD; 0 deaktiviert Hintergrundvergleiche)	Orçamento diário de comparações (USD; 0 desativa comparações em segundo plano)
Additional data paths (one per line)	附加数据路径（每行一个）	附加資料路徑（每行一個）	追加のデータパス（1 行に 1 件）	추가 데이터 경로 (한 줄에 하나씩)	Rutas de datos adicionales (una por línea)	Chemins de données supplémentaires (un par ligne)	Zusätzliche Datenpfade (einer pro Zeile)	Caminhos de dados adicionais (um por linha)
Daily specialist review budget (USD, 0 disables review)	专项评审每日预算（美元，0 停用）	專項評審每日預算（美元，0 停用）	専門レビューの日次予算（米ドル、0 で無効）	전문 검토 일일 예산(USD, 0은 사용 안 함)	Presupuesto diario de revisiones especializadas (USD, 0 desactiva)	Budget quotidien des analyses spécialisées (USD, 0 désactive)	Tagesbudget für Fachprüfungen (USD, 0 deaktiviert)	Orçamento diário de revisões especializadas (USD, 0 desativa)
Daily candidate verification budget (USD, 0 disables verification)	候选复核日预算（美元，0 停用）	候選複核日預算（美元，0 停用）	候補検証の日次予算（USD、0 で無効）	후보 검증 일일 예산 (USD, 0이면 비활성화)	Presupuesto diario de verificación de candidatos (USD, 0 para desactivar)	Budget quotidien de vérification des candidats (USD, 0 pour désactiver)	Tagesbudget für Kandidatenprüfung (USD, 0 deaktiviert die Prüfung)	Orçamento diário de verificação de candidatos (USD, 0 para desativar)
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
Improvement	自循环改进	自循環改進	自己改善	자가 개선	Mejora continua	Amélioration	Selbstverbesserung	Melhoria contínua
Failed to load improvement reports.	无法加载自循环改进问题报告。	無法載入自循環改進問題報告。	自己改善の問題レポートを読み込めませんでした。	자가 개선 문제 보고서를 불러오지 못했습니다.	No se pudieron cargar los informes de mejora.	Impossible de charger les rapports d’amélioration.	Verbesserungsberichte konnten nicht geladen werden.	Não foi possível carregar os relatórios de melhoria.
v2 task	v2 任务	v2 任務	v2 タスク	v2 작업	Tarea v2	Tâche v2	v2-Aufgabe	Tarefa v2
Archived / unmatched ({id})	归档／未匹配库（{id}）	封存／未對應庫（{id}）	アーカイブ／未一致（{id}）	보관됨 / 미일치 ({id})	Archivada / sin coincidencia ({id})	Archivée / non associée ({id})	Archiviert / nicht zugeordnet ({id})	Arquivada / sem correspondência ({id})
Open	待处理	待處理	未解決	열림	Abierto	Ouvert	Offen	Aberto
Reopened	已复开	已重開	再オープン	다시 열림	Reabierto	Rouvert	Wiedereröffnet	Reaberto
Resolved	已解决	已解決	解決済み	해결됨	Resuelto	Résolu	Gelöst	Resolvido
Improvement reports are unavailable because the business database is not configured.	业务数据库未配置，无法读取自循环改进问题报告。	業務資料庫未設定，無法讀取自循環改進問題報告。	業務データベースが設定されていないため、自己改善の問題レポートを利用できません。	업무 데이터베이스가 구성되지 않아 자가 개선 문제 보고서를 이용할 수 없습니다.	Los informes de mejora no están disponibles porque la base de datos no está configurada.	Les rapports d’amélioration sont indisponibles car la base de données n’est pas configurée.	Verbesserungsberichte sind nicht verfügbar, da die Geschäftsdatenbank nicht konfiguriert ist.	Os relatórios de melhoria não estão disponíveis porque o banco de dados não está configurado.
This issue card has been withdrawn.	该问题卡已被撤下。	此問題卡已被撤下。	この問題カードは取り下げられました。	이 문제 카드는 철회되었습니다.	Esta tarjeta de problema fue retirada.	Cette fiche de problème a été retirée.	Diese Problemkarte wurde zurückgezogen.	Este cartão de problema foi retirado.
Could not load issue details.	无法加载问题卡详情。	無法載入問題卡詳情。	問題の詳細を読み込めませんでした。	문제 세부 정보를 불러올 수 없습니다.	No se pudieron cargar los detalles del problema.	Impossible de charger les détails du problème.	Problemdetails konnten nicht geladen werden.	Não foi possível carregar os detalhes do problema.
Fix identifier must be 1–128 characters using letters, digits, or . _ : -.	修复标识须为 1–128 个字符，仅允许字母、数字及 . _ : -。	修復識別須為 1–128 個字元，僅允許字母、數字及 . _ : -。	修正識別子は 1～128 文字の英数字および . _ : - で指定してください。	수정 식별자는 영문자, 숫자 또는 . _ : -만 사용하여 1–128자여야 합니다.	El identificador de corrección debe tener de 1 a 128 caracteres con letras, dígitos o . _ : -.	L’identifiant du correctif doit contenir 1 à 128 caractères (lettres, chiffres ou . _ : -).	Die Korrektur-ID muss 1–128 Zeichen umfassen (Buchstaben, Ziffern oder . _ : -).	O identificador da correção deve ter de 1 a 128 caracteres com letras, dígitos ou . _ : -.
Verification must be plain text up to 256 characters without angle brackets or URLs.	验证结果须为最多 256 个字符的纯文本，不能包含尖括号或 URL。	驗證結果須為最多 256 個字元的純文字，不可包含角括號或 URL。	検証結果は山括弧や URL を含まない 256 文字以内のプレーンテキストで入力してください。	검증 결과는 꺾쇠괄호나 URL이 없는 256자 이하의 일반 텍스트여야 합니다.	La verificación debe ser texto plano de hasta 256 caracteres sin corchetes angulares ni URL.	La vérification doit être un texte brut d’au plus 256 caractères, sans chevrons ni URL.	Die Verifizierung muss Klartext mit höchstens 256 Zeichen ohne spitze Klammern oder URLs sein.	A verificação deve ser texto simples de até 256 caracteres, sem colchetes angulares nem URLs.
Withdraw this issue card? It will be removed from exported editions and this issue ID will not form new cards.	撤下这张问题卡？后续导出的版本将移除该卡，且同一问题 ID 不再生成新卡。	撤下這張問題卡？後續匯出的版本將移除此卡，且同一問題 ID 不再產生新卡。	この問題カードを取り下げますか？以降のエクスポート版から削除され、同じ問題 ID では新しいカードが作成されません。	이 문제 카드를 철회하시겠습니까? 이후 내보내기 버전에서 제거되며 동일한 문제 ID로 새 카드가 생성되지 않습니다.	¿Retirar esta tarjeta de problema? Se eliminará de las ediciones exportadas y este ID no creará nuevas tarjetas.	Retirer cette fiche de problème ? Elle sera supprimée des éditions exportées et cet identifiant ne créera plus de nouvelles fiches.	Diese Problemkarte zurückziehen? Sie wird aus exportierten Ausgaben entfernt und diese Problem-ID erzeugt keine neuen Karten mehr.	Retirar este cartão de problema? Ele será removido das edições exportadas e este ID não criará novos cartões.
Submitting update…	正在提交更新…	正在提交更新…	更新を送信しています…	업데이트를 제출하는 중…	Enviando actualización…	Envoi de la mise à jour…	Aktualisierung wird gesendet…	Enviando atualização…
Issue withdrawn (edition {edition}). Background export is queued.	问题卡已撤下（版本 {edition}），后台导出已入队。	問題卡已撤下（版本 {edition}），背景匯出已排入佇列。	問題カードを取り下げました（版 {edition}）。バックグラウンドのエクスポートを予約しました。	문제가 철회되었습니다 (버전 {edition}). 백그라운드 내보내기가 대기열에 등록되었습니다.	Problema retirado (edición {edition}). La exportación en segundo plano está en cola.	Problème retiré (édition {edition}). L’export en arrière-plan est en file d’attente.	Problem zurückgezogen (Ausgabe {edition}). Hintergrundexport ist eingereiht.	Problema retirado (edição {edition}). A exportação em segundo plano foi enfileirada.
Issue marked resolved (edition {edition}). Background export is queued.	问题卡已标为已解决（版本 {edition}），后台导出已入队。	問題卡已標為已解決（版本 {edition}），背景匯出已排入佇列。	問題を解決済みにしました（版 {edition}）。バックグラウンドのエクスポートを予約しました。	문제가 해결됨으로 표시되었습니다 (버전 {edition}). 백그라운드 내보내기가 대기열에 등록되었습니다.	Problema marcado como resuelto (edición {edition}). La exportación en segundo plano está en cola.	Problème marqué comme résolu (édition {edition}). L’export en arrière-plan est en file d’attente.	Problem als gelöst markiert (Ausgabe {edition}). Hintergrundexport ist eingereiht.	Problema marcado como resolvido (edição {edition}). A exportação em segundo plano foi enfileirada.
Knowledge library capacity limit reached. Free space before updating.	知识库已达到容量上限，请先释放空间后再更新。	知識庫已達容量上限，請先釋放空間再更新。	ナレッジライブラリの容量上限に達しました。空き容量を確保してから更新してください。	지식 라이브러리 용량 한도에 도달했습니다. 공간을 확보한 뒤 다시 시도하세요.	Se alcanzó el límite de capacidad de la biblioteca de conocimiento. Libera espacio antes de actualizar.	La limite de capacité de la bibliothèque de connaissances est atteinte. Libérez de l’espace avant de mettre à jour.	Kapazitätsgrenze der Wissensbibliothek erreicht. Bitte zuerst Speicherplatz freigeben.	Limite de capacidade da biblioteca de conhecimento atingido. Libere espaço antes de atualizar.
Edition conflict: the library changed. Reloading the latest version…	版本冲突：该知识库已变更，正在重新加载最新版本…	版本衝突：此知識庫已變更，正在重新載入最新版本…	版の競合：ライブラリが更新されました。最新版を再読み込みしています…	버전 충돌: 라이브러리가 변경되었습니다. 최신 버전을 다시 불러오는 중…	Conflicto de edición: la biblioteca cambió. Recargando la última versión…	Conflit d’édition : la bibliothèque a changé. Rechargement de la dernière version…	Versionskonflikt: Die Bibliothek wurde geändert. Neueste Version wird neu geladen…	Conflito de edição: a biblioteca foi alterada. Recarregando a versão mais recente…
Reloaded the latest edition after a version conflict. Review and submit again.	遇到版本冲突，已重新加载最新版本；请核对后重新提交。	遇到版本衝突，已重新載入最新版本；請核對後重新提交。	版の競合後に最新版を再読み込みしました。内容を確認して再送信してください。	버전 충돌 후 최신 버전을 다시 불러왔습니다. 확인 후 다시 제출하세요.	Se recargó la última edición tras un conflicto de versión. Revísala y vuelve a enviarla.	La dernière édition a été rechargée après un conflit de version. Vérifiez et soumettez à nouveau.	Nach einem Versionskonflikt wurde die neueste Ausgabe geladen. Bitte prüfen und erneut senden.	A edição mais recente foi recarregada após um conflito de versão. Revise e envie novamente.
The update was rejected because one or more fields were invalid.	更新被拒绝：一个或多个字段不符合要求。	更新遭拒：一或多個欄位不符合要求。	1 つ以上の項目が無効なため更新が拒否されました。	하나 이상의 필드가 유효하지 않아 업데이트가 거부되었습니다.	La actualización fue rechazada porque uno o más campos no son válidos.	La mise à jour a été rejetée car un ou plusieurs champs sont invalides.	Die Aktualisierung wurde abgelehnt, da ein oder mehrere Felder ungültig sind.	A atualização foi rejeitada porque um ou mais campos são inválidos.
This issue or reference task is no longer available for updates.	该问题卡或关联的参考任务已不可用于更新。	此問題卡或關聯的參考任務已無法用於更新。	この問題または参照タスクは更新に利用できなくなりました。	이 문제 또는 참조 작업은 더 이상 업데이트할 수 없습니다.	Este problema o su tarea de referencia ya no están disponibles para actualizaciones.	Ce problème ou sa tâche de référence n’est plus disponible pour les mises à jour.	Dieses Problem oder die Referenzaufgabe steht nicht mehr für Aktualisierungen zur Verfügung.	Este problema ou a tarefa de referência não está mais disponível para atualizações.
Improvement loop	自循环改进	自循環改進	自己改善ループ	자가 개선 루프	Bucle de mejora	Boucle d’amélioration	Verbesserungsschleife	Ciclo de melhoria
Model chain: {chain}	模型链：{chain}	模型鏈：{chain}	モデルチェーン：{chain}	모델 체인: {chain}	Cadena de modelos: {chain}	Chaîne de modèles : {chain}	Modellkette: {chain}	Cadeia de modelos: {chain}
Read-only review of saved libraries	当前未启用，仅支持只读查看已有知识库	目前未啟用，僅支援唯讀檢視現有知識庫	無効のため保存済みライブラリの閲覧のみ可能です	비활성화됨: 저장된 라이브러리 읽기 전용 조회	Revisión de solo lectura de bibliotecas guardadas	Consultation en lecture seule des bibliothèques enregistrées	Nur-Lese-Ansicht gespeicherter Bibliotheken	Consulta somente leitura das bibliotecas salvas
Knowledge quota	知识库配额	知識庫配額	ナレッジ容量	지식 라이브러리 한도	Cuota de conocimiento	Quota de connaissances	Wissenskontingent	Cota de conhecimento
Active issue cards	活跃问题卡	活躍問題卡	未解決の問題カード	활성 문제 카드	Tarjetas de problemas activas	Fiches de problèmes actives	Aktive Problemkarten	Cartões de problemas ativos
Closed	已关闭	已關閉	クローズ済み	닫힘	Cerrados	Fermés	Geschlossen	Fechados
Open {open} · Reopened {reopened} · Resolved {resolved} · Closed {closed} · Withdrawn {withdrawn}	待处理 {open} · 复开 {reopened} · 已解决 {resolved} · 已关闭 {closed} · 已撤下 {withdrawn}	待處理 {open} · 重開 {reopened} · 已解決 {resolved} · 已關閉 {closed} · 已撤下 {withdrawn}	未解決 {open} · 再オープン {reopened} · 解決済み {resolved} · クローズ済み {closed} · 取下げ {withdrawn}	열림 {open} · 다시 열림 {reopened} · 해결됨 {resolved} · 닫힘 {closed} · 철회됨 {withdrawn}	Abiertos {open} · Reabiertos {reopened} · Resueltos {resolved} · Cerrados {closed} · Retirados {withdrawn}	Ouverts {open} · Rouverts {reopened} · Résolus {resolved} · Fermés {closed} · Retirés {withdrawn}	Offen {open} · Wiedereröffnet {reopened} · Gelöst {resolved} · Geschlossen {closed} · Zurückgezogen {withdrawn}	Abertos {open} · Reabertos {reopened} · Resolvidos {resolved} · Fechados {closed} · Retirados {withdrawn}
Overflow {overflow} · Review needed {review}	超限溢出 {overflow} · 待人工复核 {review}	超限溢位 {overflow} · 待人工複核 {review}	上限超過 {overflow} · 要確認 {review}	초과 {overflow} · 검토 필요 {review}	Desbordados {overflow} · Requieren revisión {review}	Débordement {overflow} · Révision requise {review}	Überlauf {overflow} · Prüfung nötig {review}	Excedentes {overflow} · Revisão necessária {review}
Diagnostic jobs	诊断作业	診斷作業	診断ジョブ	진단 작업	Trabajos de diagnóstico	Tâches de diagnostic	Diagnoseaufträge	Tarefas de diagnóstico
Exported {exported} · Waiting export {applied} · Pending {pending} · Failed {failed}	已导出 {exported} · 等待导出 {applied} · 待处理 {pending} · 失败 {failed}	已匯出 {exported} · 等待匯出 {applied} · 待處理 {pending} · 失敗 {failed}	出力済み {exported} · 出力待ち {applied} · 待機中 {pending} · 失敗 {failed}	내보냄 {exported} · 내보내기 대기 {applied} · 대기 중 {pending} · 실패 {failed}	Exportados {exported} · Esperando exportación {applied} · Pendientes {pending} · Fallidos {failed}	Exportés {exported} · En attente d’export {applied} · En attente {pending} · Échoués {failed}	Exportiert {exported} · Export ausstehend {applied} · Ausstehend {pending} · Fehlgeschlagen {failed}	Exportados {exported} · Aguardando exportação {applied} · Pendentes {pending} · Falhos {failed}
Oldest backlog: {age}	最老积压时长：{age}	最久積壓時間：{age}	最古の滞留時間：{age}	가장 오래된 대기 시간: {age}	Retraso más antiguo: {age}	Plus ancien retard : {age}	Ältester Rückstau: {age}	Pendência mais antiga: {age}
No pending backlog	当前无待处理积压	目前無待處理積壓	滞留中のジョブはありません	대기 중인 적체 없음	Sin trabajos pendientes acumulados	Aucun retard en attente	Kein ausstehender Rückstau	Sem pendências acumuladas
All libraries	全部知识库	全部知識庫	すべてのライブラリ	모든 라이브러리	Todas las bibliotecas	Toutes les bibliothèques	Alle Bibliotheken	Todas as bibliotecas
All statuses	全部状态	全部狀態	すべてのステータス	모든 상태	Todos los estados	Tous les statuts	Alle Status	Todos os status
Open & reopened	待处理与复开	待處理與重開	未解決・再オープン	열림 및 다시 열림	Abiertos y reabiertos	Ouverts et rouverts	Offen & wiedereröffnet	Abertos e reabertos
All components	全部组件	全部元件	すべてのコンポーネント	모든 구성 요소	Todos los componentes	Tous les composants	Alle Komponenten	Todos os componentes
Unresolved first	未解决优先	未解決優先	未解決を優先	미해결 우선	Sin resolver primero	Non résolus d’abord	Ungelöste zuerst	Não resolvidos primeiro
Most affected tasks	按受影响任务数	依受影響任務數	影響タスク数順	영향받은 작업 수순	Más tareas afectadas	Plus de tâches affectées	Meiste betroffene Aufgaben	Mais tarefas afetadas
Most recently seen	按最近发生时间	依最近發生時間	最新発生順	최근 발생순	Vistos más recientemente	Observés le plus récemment	Zuletzt aufgetreten	Vistos mais recentemente
First seen	首次发生	首次發生	初回発生	최초 발생	Primera aparición	Première apparition	Erstes Auftreten	Primeira ocorrência
Search code, stage, analysis, or ID…	搜索问题码、阶段、分析或 ID…	搜尋問題碼、階段、分析或 ID…	コード・段階・分析・ID を検索…	코드, 단계, 분석 또는 ID 검색…	Buscar código, fase, análisis o ID…	Rechercher code, étape, analyse ou ID…	Code, Phase, Analyse oder ID suchen…	Pesquisar código, etapa, análise ou ID…
Search	搜索	搜尋	検索	검색	Buscar	Rechercher	Suchen	Pesquisar
Library	知识库	知識庫	ライブラリ	라이브러리	Biblioteca	Bibliothèque	Bibliothek	Biblioteca
Component	组件	元件	コンポーネント	구성 요소	Componente	Composant	Komponente	Componente
Sort	排序	排序	並び替え	정렬	Ordenar	Trier	Sortieren	Ordenar
Page {page} · {shown} of {total} issues	第 {page} 页 · 当前显示 {shown} / 共 {total} 条问题	第 {page} 頁 · 目前顯示 {shown} / 共 {total} 筆問題	{page} ページ · {total} 件中 {shown} 件表示	{page}페이지 · 전체 {total}건 중 {shown}건 표시	Página {page} · {shown} de {total} problemas	Page {page} · {shown} sur {total} problèmes	Seite {page} · {shown} von {total} Problemen	Página {page} · {shown} de {total} problemas
No issue reports match the current filters.	没有符合当前筛选条件的问题报告。	沒有符合目前篩選條件的問題報告。	現在のフィルターに一致する問題レポートがありません。	현재 필터와 일치하는 문제 보고서가 없습니다.	Ningún informe de problema coincide con los filtros actuales.	Aucun rapport de problème ne correspond aux filtres actuels.	Keine Problemberichte entsprechen den aktuellen Filtern.	Nenhum relatório de problema corresponde aos filtros atuais.
No improvement issue reports recorded yet.	尚未记录任何自循环改进问题报告。	尚未記錄任何自循環改進問題報告。	自己改善の問題レポートはまだ記録されていません。	아직 기록된 자가 개선 문제 보고서가 없습니다.	Todavía no se han registrado informes de mejora.	Aucun rapport d’amélioration n’a encore été enregistré.	Es wurden noch keine Verbesserungsberichte aufgezeichnet.	Ainda não há relatórios de melhoria registrados.
Observations: {samples} · Notes: {notes}	观测样本：{samples} · 补充说明：{notes}	觀測樣本：{samples} · 補充說明：{notes}	観測例：{samples} · 補足：{notes}	관찰 사례: {samples} · 참고: {notes}	Observaciones: {samples} · Notas: {notes}	Observations : {samples} · Notes : {notes}	Beobachtungen: {samples} · Hinweise: {notes}	Observações: {samples} · Notas: {notes}
Details	详情	詳情	詳細	세부 정보	Detalles	Détails	Details	Detalhes
First: {time}	首次：{time}	首次：{time}	初回：{time}	최초: {time}	Primera: {time}	Première : {time}	Erstmalig: {time}	Primeira: {time}
Issue	问题	問題	問題	문제	Problema	Problème	Problem	Problema
Affected tasks	受影响任务数	受影響任務數	影響タスク数	영향받은 작업 수	Tareas afectadas	Tâches affectées	Betroffene Aufgaben	Tarefas afetadas
Last seen	最近发生	最近發生	最終発生	최근 발생	Última aparición	Dernière apparition	Zuletzt aufgetreten	Última ocorrência
Possible cause	可能原因	可能原因	考えられる原因	가능한 원인	Causa posible	Cause possible	Mögliche Ursache	Causa possível
Recent diagnostic jobs ({count})	最近诊断作业（{count}）	最近診斷作業（{count}）	最近の診断ジョブ（{count}）	최근 진단 작업 ({count})	Trabajos de diagnóstico recientes ({count})	Tâches de diagnostic récentes ({count})	Letzte Diagnoseaufträge ({count})	Tarefas de diagnóstico recentes ({count})
Summary counts cover the latest {count} diagnostic runs.	汇总计数覆盖最近 {count} 次诊断运行。	彙總計數涵蓋最近 {count} 次診斷執行。	集計値は直近 {count} 件の診断実行に基づいています。	요약 수치는 최근 {count}건의 진단 실행 기준입니다.	Los totales reflejan las últimas {count} ejecuciones de diagnóstico.	Les totaux portent sur les {count} dernières exécutions de diagnostic.	Die Summen umfassen die letzten {count} Diagnosedurchläufe.	Os totais abrangem as últimas {count} execuções de diagnóstico.
No diagnostic jobs recorded yet.	尚未记录任何诊断作业。	尚未記錄任何診斷作業。	診断ジョブはまだ記録されていません。	아직 기록된 진단 작업이 없습니다.	Todavía no se han registrado trabajos de diagnóstico.	Aucune tâche de diagnostic n’a encore été enregistrée.	Es wurden noch keine Diagnoseaufträge aufgezeichnet.	Ainda não há tarefas de diagnóstico registradas.
Preview ({count}): {codes}	预览（{count}）：{codes}	預覽（{count}）：{codes}	プレビュー（{count}）：{codes}	미리보기 ({count}): {codes}	Vista previa ({count}): {codes}	Aperçu ({count}) : {codes}	Vorschau ({count}): {codes}	Prévia ({count}): {codes}
Source	来源入口	來源入口	ソース	출처	Origen	Source	Quelle	Origem
Task	任务	任務	タスク	작업	Tarea	Tâche	Aufgabe	Tarefa
Diagnosis status	诊断状态	診斷狀態	診断ステータス	진단 상태	Estado del diagnóstico	Statut du diagnostic	Diagnosestatus	Status do diagnóstico
Reason / Preview	原因／预览	原因／預覽	理由／プレビュー	사유 / 미리보기	Motivo / Vista previa	Motif / Aperçu	Grund / Vorschau	Motivo / Prévia
Loading improvement reports…	正在加载自循环改进问题报告…	正在載入自循環改進問題報告…	自己改善の問題レポートを読み込み中…	자가 개선 문제 보고서를 불러오는 중…	Cargando informes de mejora…	Chargement des rapports d’amélioration…	Verbesserungsberichte werden geladen…	Carregando relatórios de melhoria…
Showing {shown} of {total} issue reports across {libraries} libraries.	当前显示 {shown} / 共 {total} 条问题报告（分布于 {libraries} 个知识库）。	目前顯示 {shown} / 共 {total} 筆問題報告（分布於 {libraries} 個知識庫）。	{libraries} 件のライブラリから {total} 件中 {shown} 件の問題レポートを表示しています。	{libraries}개 라이브러리에서 전체 {total}건 중 {shown}건의 문제 보고서를 표시합니다.	Mostrando {shown} de {total} informes de problemas en {libraries} bibliotecas.	Affichage de {shown} rapports de problèmes sur {total} dans {libraries} bibliothèques.	{shown} von {total} Problemberichten in {libraries} Bibliotheken werden angezeigt.	Exibindo {shown} de {total} relatórios de problemas em {libraries} bibliotecas.
Issue report details	问题报告详情	問題報告詳情	問題レポートの詳細	문제 보고서 세부 정보	Detalles del informe de problema	Détails du rapport de problème	Details zum Problembericht	Detalhes do relatório de problema
Issue ID	问题 ID	問題 ID	問題 ID	문제 ID	ID del problema	ID du problème	Problem-ID	ID do problema
Component / Stage	组件／阶段	元件／階段	コンポーネント／段階	구성 요소 / 단계	Componente / Fase	Composant / Étape	Komponente / Phase	Componente / Etapa
Observations	观测记录	觀測記錄	観測記録	관찰 기록	Observaciones	Observations	Beobachtungen	Observações
Suggested check	建议验证方法	建議驗證方法	推奨の確認方法	권장 확인 방법	Comprobación sugerida	Vérification suggérée	Empfohlene Prüfung	Verificação sugerida
Other explanations to verify	其他待验证解释	其他待驗證解釋	検証すべき他の仮説	확인이 필요한 다른 설명	Otras explicaciones por verificar	Autres explications à vérifier	Weitere zu prüfende Erklärungen	Outras explicações a verificar
Resolution	解决记录	解決記錄	解決内容	해결 내역	Resolución	Résolution	Lösung	Resolução
Fix	修复标识	修復識別	修正	수정	Corrección	Correctif	Korrektur	Correção
Verified build	验证构建	驗證組建	検証ビルド	검증 빌드	Compilación verificada	Version vérifiée	Geprüfter Build	Compilação verificada
Verified snapshot	验证快照	驗證快照	検証スナップショット	검증 스냅샷	Instantánea verificada	Instantané vérifié	Geprüfter Snapshot	Instantâneo verificado
Verification	验证结果	驗證結果	検証結果	검증 결과	Verificación	Vérification	Verifizierung	Verificação
Recorded	记录时间	記錄時間	記録日時	기록 시각	Registrado	Enregistré	Aufgezeichnet	Registrado
Manage issue	处理问题卡	處理問題卡	問題カードの管理	문제 카드 관리	Gestionar problema	Gérer le problème	Problem verwalten	Gerenciar problema
Edition {edition} · Reference task {task}	版本 {edition} · 参考任务 {task}	版本 {edition} · 參考任務 {task}	版 {edition} · 参照タスク {task}	버전 {edition} · 참조 작업 {task}	Edición {edition} · Tarea de referencia {task}	Édition {edition} · Tâche de référence {task}	Ausgabe {edition} · Referenzaufgabe {task}	Edição {edition} · Tarefa de referência {task}
Fix identifier	修复标识	修復識別	修正識別子	수정 식별자	Identificador de corrección	Identifiant du correctif	Korrektur-ID	Identificador da correção
Verification result	验证结果	驗證結果	検証結果	검증 결과	Resultado de verificación	Résultat de vérification	Verifizierungsergebnis	Resultado da verificação
Describe how the fix was verified…	简述验证修复的方式与结果…	簡述驗證修復的方式與結果…	修正の検証内容と結果を簡潔に入力…	수정 검증 방법과 결과를 간단히 입력하세요…	Describe cómo se verificó la corrección…	Décrivez comment le correctif a été vérifié…	Beschreiben Sie, wie die Korrektur geprüft wurde…	Descreva como a correção foi verificada…
Close for insufficient evidence	因证据不足关闭	因證據不足關閉	証拠不足でクローズ	증거 부족으로 닫기	Cerrar por falta de pruebas	Clore faute de preuves	Wegen unzureichender Nachweise schließen	Encerrar por falta de evidências
Close for insufficient evidence? New observations may reopen this issue.	确认因证据不足关闭？有新观测时，问题卡可能复开。	確定因證據不足關閉？有新觀測時，問題卡可能重新開啟。	証拠不足でクローズしますか？ 新たな観測により再度開かれることがあります。	증거 부족으로 닫을까요? 새 관측 결과에 따라 다시 열릴 수 있습니다.	¿Cerrar por falta de pruebas? Nuevas observaciones pueden reabrir el problema.	Clore faute de preuves ? De nouvelles observations peuvent rouvrir ce problème.	Wegen unzureichender Nachweise schließen? Neue Beobachtungen können das Problem erneut öffnen.	Encerrar por falta de evidências? Novas observações podem reabrir o problema.
Closed for insufficient evidence (edition {edition}). Background export is queued.	已因证据不足关闭（版本 {edition}），后台导出已入队。	已因證據不足關閉（版本 {edition}），背景匯出已排入佇列。	証拠不足でクローズしました（版 {edition}）。バックグラウンドのエクスポートを予約しました。	증거 부족으로 닫았습니다(버전 {edition}). 백그라운드 내보내기가 대기 중입니다.	Cerrado por falta de pruebas (edición {edition}). Exportación en cola.	Clos faute de preuves (édition {edition}). Export en attente.	Wegen unzureichender Nachweise geschlossen (Ausgabe {edition}). Export eingereiht.	Encerrado por falta de evidências (edição {edition}). Exportação na fila.
The reason must be plain text up to 256 characters without angle brackets or URLs.	原因须为 1 至 256 个字符的纯文本，不能含尖括号或网址。	原因須為 1 至 256 個字元的純文字，不得含角括號或網址。	理由は山括弧や URL を含まない 256 文字以内のプレーンテキストで入力してください。	이유는 꺾쇠괄호나 URL 없이 일반 텍스트 256자 이내로 입력하세요.	El motivo debe ser texto sin formato de hasta 256 caracteres, sin corchetes angulares ni URL.	Le motif doit être en texte brut de 256 caractères maximum, sans chevrons ni URL.	Der Grund darf höchstens 256 Zeichen Klartext ohne spitze Klammern oder URLs enthalten.	O motivo deve ser texto simples de até 256 caracteres, sem sinais de menor ou maior ou URLs.
Mark resolved	标记已解决	標記為已解決	解決済みにする	해결됨으로 표시	Marcar como resuelto	Marquer comme résolu	Als gelöst markieren	Marcar como resolvido
Withdraw issue	撤下问题卡	撤下問題卡	問題カードを取り下げる	문제 카드 철회	Retirar problema	Retirer le problème	Problem zurückziehen	Retirar problema
Pending	待处理	待處理	待機中	대기 중	Pendiente	En attente	Ausstehend	Pendente
Waiting export	等待导出	等待匯出	出力待ち	내보내기 대기	Esperando exportación	En attente d’export	Export ausstehend	Aguardando exportação
Exported	已导出	已匯出	出力済み	내보냄	Exportado	Exporté	Exportiert	Exportado
No issue	未发现问题	未發現問題	問題なし	문제 없음	Sin problemas	Aucun problème	Kein Problem	Sem problemas
Insufficient evidence	证据不足	證據不足	証拠不足	증거 부족	Evidencia insuficiente	Preuves insuffisantes	Unzureichende Nachweise	Evidência insuficiente
Review run	普通评审	一般審查	通常レビュー	일반 검토	Revisión normal	Revue standard	Prüfungsdurchlauf	Execução de revisão
Auto-commit	自动提交批次	自動提交批次	自動コミット	자동 커밋	Commit automático	Commit automatique	Auto-Commit	Commit automático
Machine API	机器 API	機器 API	マシン API	머신 API	API automática	API machine	Maschinen-API	API de máquina
IM command	IM 命令	IM 命令	IM コマンド	IM 명령	Comando de IM	Commande IM	IM-Befehl	Comando de IM
Improvement loop is currently disabled. Saved reports are shown in read-only mode.	自循环改进当前未启用，已保存的问题报告仅以只读方式展示。	自循環改進目前未啟用，已儲存的問題報告僅以唯讀方式顯示。	自己改善ループは現在無効です。保存済みレポートは閲覧専用で表示されます。	자가 개선 루프가 현재 비활성화되어 있습니다. 저장된 보고서는 읽기 전용으로 표시됩니다.	El bucle de mejora está deshabilitado. Los informes guardados se muestran en modo de solo lectura.	La boucle d’amélioration est désactivée. Les rapports enregistrés sont affichés en lecture seule.	Die Verbesserungsschleife ist derzeit deaktiviert. Gespeicherte Berichte werden schreibgeschützt angezeigt.	O ciclo de melhoria está desativado. Os relatórios salvos são exibidos em modo somente leitura.
An export is currently in progress for this library. Refresh shortly to update issues.	该知识库正在后台导出中，请稍后刷新后再执行更新。	此知識庫正在背景匯出中，請稍後重新整理再執行更新。	このライブラリは現在バックグラウンドでエクスポート中です。しばらくしてから更新してください。	이 라이브러리는 현재 백그라운드에서 내보내는 중입니다. 잠시 후 새로 고침하여 업데이트하세요.	Hay una exportación en curso para esta biblioteca. Actualiza en unos instantes para modificar problemas.	Un export est en cours pour cette bibliothèque. Actualisez dans un instant pour modifier les problèmes.	Für diese Bibliothek läuft derzeit ein Export. Bitte kurz warten und neu laden.	Uma exportação está em andamento para esta biblioteca. Atualize em breve para alterar problemas.
No retained exported v2 task is available for this library to trigger a re-export.	该知识库在保留期内没有已导出的 v2 任务，无法通过面板触发重新导出。	此知識庫在保留期內沒有已匯出的 v2 任務，無法透過面板觸發重新匯出。	このライブラリには再エクスポートを起動できる保持中の出力済み v2 タスクがありません。	이 라이브러리에 다시 내보내기를 실행할 보존된 내보내기 완료 v2 작업이 없습니다.	No hay ninguna tarea v2 exportada retenida en esta biblioteca para iniciar una nueva exportación.	Aucune tâche v2 exportée conservée n’est disponible pour cette bibliothèque afin de relancer l’export.	Für diese Bibliothek ist keine aufbewahrte exportierte v2-Aufgabe zum erneuten Export vorhanden.	Não há nenhuma tarefa v2 exportada retida nesta biblioteca para acionar uma nova exportação.
v2 orchestration runtime is not active on this server.	当前服务未启用 v2 编排运行时，无法通过面板修改问题卡。	目前服務未啟用 v2 編排執行階段，無法透過面板修改問題卡。	このサーバーでは v2 オーケストレーションランタイムが有効ではありません。	이 서버에서 v2 오케스트레이션 런타임이 활성화되어 있지 않습니다.	El entorno de orquestación v2 no está activo en este servidor.	Le moteur d’orchestration v2 n’est pas actif sur ce serveur.	Die v2-Orchestrierungslaufzeit ist auf diesem Server nicht aktiv.	O runtime de orquestração v2 não está ativo neste servidor.
Issue updates are currently unavailable.	当前无法更新问题卡。	目前無法更新問題卡。	現在、問題カードを更新できません。	현재 문제 카드를 업데이트할 수 없습니다.	Las actualizaciones de problemas no están disponibles actualmente.	Les mises à jour des problèmes sont actuellement indisponibles.	Problemaktualisierungen sind derzeit nicht verfügbar.	As atualizações de problemas não estão disponíveis no momento.
Trends	趋势	趨勢	推移	추이	Tendencias	Tendances	Verlauf	Tendências
Metrics	指标	指標	指標	지표	Métricas	Indicateurs	Kennzahlen	Métricas
Granularity	时间粒度	時間粒度	集計間隔	집계 간격	Granularidad	Intervalle	Zeitauflösung	Granularidade
Last 6 hours	最近 6 小时	最近 6 小時	過去 6 時間	최근 6시간	Últimas 6 horas	6 dernières heures	Letzte 6 Stunden	Últimas 6 horas
Custom time range	自定义时间范围	自訂時間範圍	カスタム期間	사용자 지정 기간	Intervalo personalizado	Période personnalisée	Eigener Zeitraum	Período personalizado
From (local time)	起点（本地时间）	起點（本地時間）	開始（現地時刻）	시작(현지 시간)	Desde (hora local)	Début (heure locale)	Von (Ortszeit)	De (hora local)
To (local time)	终点（本地时间）	終點（本地時間）	終了（現地時刻）	종료(현지 시간)	Hasta (hora local)	Fin (heure locale)	Bis (Ortszeit)	Até (hora local)
Apply time range	应用时间范围	套用時間範圍	期間を適用	기간 적용	Aplicar intervalo	Appliquer la période	Zeitraum anwenden	Aplicar período
Selected time bucket	选中的时间段	選取的時間段	選択した時間帯	선택한 시간 구간	Intervalo seleccionado	Intervalle sélectionné	Ausgewähltes Intervall	Intervalo selecionado
Zoom to this bucket	放大到此时间段	放大至此時間段	この時間帯に拡大	이 구간 확대	Ampliar este intervalo	Agrandir cet intervalle	Dieses Intervall vergrößern	Ampliar este intervalo
Choose an increasing time range of up to 31 days.	请选择起点早于终点、最长 31 天的时间范围。	請選擇起點早於終點、最長 31 天的時間範圍。	開始が終了より前で、31 日以内の期間を選んでください。	시작이 종료보다 앞서는 최대 31일의 기간을 선택하세요.	Elige un intervalo ascendente de hasta 31 días.	Choisissez une période croissante de 31 jours maximum.	Wählen Sie einen aufsteigenden Zeitraum von höchstens 31 Tagen.	Escolha um período crescente de até 31 dias.
Misrouting and sample coverage	误派率和样本覆盖	誤派率和樣本涵蓋	誤振り分け率とサンプル網羅率	라우팅 오류와 표본 범위	Enrutamiento erróneo y cobertura	Erreurs de routage et couverture	Fehlzuordnung und Stichprobenabdeckung	Erros de roteamento e cobertura
Sample coverage by tier	按档位看样本覆盖	按級別查看樣本涵蓋	段階別サンプル網羅率	등급별 표본 범위	Cobertura por nivel	Couverture par niveau	Abdeckung nach Stufe	Cobertura por nível
Effective sample size	有效样本量	有效樣本數	有効サンプル数	유효 표본 크기	Tamaño efectivo de muestra	Taille effective de l’échantillon	Effektive Stichprobengröße	Tamanho efetivo da amostra
Sample disagreements	回判分歧	複判分歧	判定の不一致	판정 불일치	Discrepancias de evaluación	Désaccords d’évaluation	Bewertungsabweichungen	Divergências de avaliação
Shadow jobs and costs	影子作业和费用	影子作業和費用	シャドウジョブと費用	섀도 작업 및 비용	Tareas en sombra y costes	Tâches parallèles et coûts	Schattenläufe und Kosten	Tarefas sombra e custos
Review routing strategies	评审选路策略	審查選路策略	レビュー振り分け戦略	검토 라우팅 전략	Estrategias de enrutamiento	Stratégies de routage	Routingstrategien	Estratégias de roteamento
Task planning strategies	任务规划策略	任務規劃策略	タスク計画戦略	작업 계획 전략	Estrategias de planificación	Stratégies de planification	Planungsstrategien	Estratégias de planejamento
Cache hit rates and latency	快照命中率和耗时	快照命中率和耗時	キャッシュヒット率と遅延	캐시 적중률 및 지연	Aciertos de caché y latencia	Taux de réussite du cache et latence	Cache-Trefferquote und Latenz	Taxas de acerto do cache e latência
Snapshot lookups	快照查找	快照查找	スナップショット検索	스냅샷 조회	Búsqueda de instantáneas	Recherche d’instantanés	Snapshot-Suchen	Consultas de snapshots
Snapshot builds	快照构建	快照建置	スナップショット構築	스냅샷 생성	Creación de instantáneas	Création d’instantanés	Snapshot-Erstellung	Criação de snapshots
Query results	查询结果	查詢結果	クエリ結果	쿼리 결과	Resultados de consulta	Résultats des requêtes	Abfrageergebnisse	Resultados de consultas
Search latency	搜索耗时	搜尋耗時	検索遅延	검색 지연	Latencia de búsqueda	Latence de recherche	Suchlatenz	Latência de busca
Search plans	搜索计划	搜尋計畫	検索プラン	검색 계획	Planes de búsqueda	Plans de recherche	Suchpläne	Planos de busca
Incremental builds	增量构建	增量建置	増分ビルド	증분 빌드	Compilaciones incrementales	Constructions incrémentales	Inkrementelle Builds	Compilações incrementais
Index validation	索引校验	索引驗證	インデックス検証	인덱스 검증	Validación de índices	Validation d’index	Indexvalidierung	Validação de índices
Automatic	自动	自動	自動	자동	Automático	Automatique	Automatisch	Automático
5 minutes	5 分钟	5 分鐘	5 分	5분	5 minutos	5 minutes	5 Minuten	5 minutos
15 minutes	15 分钟	15 分鐘	15 分	15분	15 minutos	15 minutes	15 Minuten	15 minutos
1 hour	1 小时	1 小時	1 時間	1시간	1 hora	1 heure	1 Stunde	1 hora
6 hours	6 小时	6 小時	6 時間	6시간	6 horas	6 heures	6 Stunden	6 horas
1 day	1 天	1 天	1 日	1일	1 día	1 jour	1 Tag	1 dia
Rates	比例	比例	比率	비율	Tasas	Taux	Quoten	Taxas
Counts	计数	計數	件数	건수	Totales	Comptages	Anzahlen	Contagens
Latency	耗时	耗時	遅延	지연	Latencia	Latence	Latenz	Latência
Logical capacity	逻辑容量	邏輯容量	論理容量	논리 용량	Capacidad lógica	Capacité logique	Logische Kapazität	Capacidade lógica
Known costs	已知费用	已知費用	既知の費用	확인된 비용	Costes conocidos	Coûts connus	Bekannte Kosten	Custos conhecidos
No recorded activity	没有已记录的活动	沒有已記錄的活動	記録されたアクティビティなし	기록된 활동 없음	Sin actividad registrada	Aucune activité enregistrée	Keine aufgezeichnete Aktivität	Nenhuma atividade registrada
Outside retention	超出保留期	超出保留期	保存期間外	보존 기간 외	Fuera de la retención	Hors conservation	Außerhalb der Aufbewahrungszeit	Fora da retenção
Partial data	部分数据	部分資料	一部のデータのみ	부분 데이터	Datos parciales	Données partielles	Teildaten	Dados parciais
No samples	没有样本	沒有樣本	サンプルなし	표본 없음	Sin muestras	Aucun échantillon	Keine Stichproben	Sem amostras
Above the largest latency bucket	超过最大耗时分桶上界	超過最大耗時分桶上限	最大遅延区間を超過	최대 지연 구간 초과	Supera el intervalo máximo de latencia	Au-delà de l’intervalle maximal de latence	Über dem größten Latenzintervall	Acima do maior intervalo de latência
Insufficient routing assessment coverage	选路回判覆盖不足	選路複判涵蓋不足	振り分け評価の網羅率が不足	라우팅 평가 범위 부족	Cobertura de evaluación insuficiente	Couverture d’évaluation insuffisante	Unzureichende Bewertungsabdeckung	Cobertura de avaliação insuficiente
95% interval	95% 区间	95% 區間	95% 区間	95% 구간	Intervalo del 95 %	Intervalle à 95 %	95-%-Intervall	Intervalo de 95%
Samples: {count}	样本数 {count}	樣本數 {count}	サンプル数 {count}	표본 {count}개	Muestras: {count}	Échantillons : {count}	Stichproben: {count}	Amostras: {count}
Partial time bucket	时间段未完整覆盖	時間段未完整涵蓋	部分時間帯	부분 시간 구간	Intervalo parcial	Intervalle partiel	Teilintervall	Intervalo parcial
Inventory hour	盘点小时	盤點小時	計測時間帯	인벤토리 시간	Hora del inventario	Heure de l’inventaire	Inventurstunde	Hora do inventário
Use arrow keys to explore and Enter to open details.	用方向键浏览，按 Enter 查看明细。	用方向鍵瀏覽，按 Enter 查看明細。	矢印キーで移動し、Enter で詳細を開きます。	방향키로 탐색하고 Enter 키로 세부 정보를 여세요.	Usa las flechas y pulsa Intro para abrir los detalles.	Utilisez les flèches et Entrée pour ouvrir les détails.	Mit den Pfeiltasten erkunden und mit der Eingabetaste Details öffnen.	Use as setas e Enter para abrir os detalhes.
Loading trends…	正在加载趋势…	正在載入趨勢…	推移を読み込み中…	추이 로딩 중…	Cargando tendencias…	Chargement des tendances…	Verlauf wird geladen…	Carregando tendências…
Resolution: {step}	粒度 {step}	粒度 {step}	間隔 {step}	간격: {step}	Resolución: {step}	Intervalle : {step}	Zeitauflösung: {step}	Granularidade: {step}
Only recorded search activity is included.	仅统计已记录的搜索活动。	僅統計已記錄的搜尋活動。	記録された検索のみを集計します。	기록된 검색만 집계합니다.	Solo se incluye la actividad de búsqueda registrada.	Seule l’activité de recherche enregistrée est incluse.	Nur aufgezeichnete Suchaktivität wird berücksichtigt.	Apenas atividades de busca registradas são incluídas.
Only recorded routing activity is included.	仅统计已记录的选路活动。	僅統計已記錄的選路活動。	記録された振り分けのみを集計します。	기록된 라우팅만 집계합니다.	Solo se incluye la actividad de enrutamiento registrada.	Seule l’activité de routage enregistrée est incluse.	Nur aufgezeichnete Routingaktivität wird berücksichtigt.	Apenas atividades de roteamento registradas são incluídas.
Use {step} buckets	使用 {step} 粒度	使用 {step} 粒度	{step}間隔を使う	{step} 간격 사용	Usar intervalos de {step}	Utiliser des intervalles de {step}	Intervalle von {step} verwenden	Usar intervalos de {step}
Trend data is unavailable.	趋势数据暂不可用。	趨勢資料暫時無法使用。	推移データを利用できません。	추이 데이터를 사용할 수 없습니다.	Los datos de tendencias no están disponibles.	Les données de tendance sont indisponibles.	Verlaufsdaten sind nicht verfügbar.	Os dados de tendência estão indisponíveis.
Simple tier	简单档	簡單級	簡易段階	간단 등급	Nivel simple	Niveau simple	Einfache Stufe	Nível simples
Complex tier	复杂档	複雜級	複雑段階	복잡 등급	Nivel complejo	Niveau complexe	Komplexe Stufe	Nível complexo
Effective simple samples	简单档有效样本	簡單級有效樣本	簡易段階の有効サンプル	간단 등급 유효 표본	Muestras simples efectivas	Échantillons simples effectifs	Effektive einfache Stichproben	Amostras simples efetivas
Effective complex samples	复杂档有效样本	複雜級有效樣本	複雑段階の有効サンプル	복잡 등급 유효 표본	Muestras complejas efectivas	Échantillons complexes effectifs	Effektive komplexe Stichproben	Amostras complexas efetivas
Required effective samples	所需有效样本	所需有效樣本	必要な有効サンプル	필요한 유효 표본	Muestras efectivas necesarias	Échantillons effectifs requis	Erforderliche effektive Stichproben	Amostras efetivas necessárias
Other strategies	其他策略	其他策略	その他の戦略	기타 전략	Otras estrategias	Autres stratégies	Andere Strategien	Outras estratégias
Simple-to-complex shadow	简单档到复杂档影子	簡單級到複雜級影子	簡易から複雑へのシャドウ	간단에서 복잡으로 섀도	Comparación de simple a complejo	Comparaison de simple à complexe	Schattenlauf von einfach zu komplex	Comparação de simples para complexo
Complex-to-simple replay	复杂档到简单档回放	複雜級到簡單級重播	複雑から簡易への再実行	복잡에서 간단으로 재생	Repetición de complejo a simple	Rejeu de complexe à simple	Wiedergabe von komplex zu einfach	Repetição de complexo para simples
Reference jobs	参考作业	參考作業	参照ジョブ	참조 작업	Tareas de referencia	Tâches de référence	Referenzläufe	Tarefas de referência
Settled reference jobs	已结算参考作业	已結算參考作業	精算済み参照ジョブ	정산된 참조 작업	Tareas de referencia liquidadas	Tâches de référence réglées	Abgerechnete Referenzläufe	Tarefas de referência apuradas
Jobs with unknown cost	费用未知作业	費用未知作業	費用不明のジョブ	비용 미확인 작업	Tareas de coste desconocido	Tâches au coût inconnu	Läufe mit unbekannten Kosten	Tarefas com custo desconhecido
Known reference cost	已知参考费用	已知參考費用	既知の参照費用	확인된 참조 비용	Coste de referencia conocido	Coût de référence connu	Bekannte Referenzkosten	Custo de referência conhecido
Query latency p50 (bucket upper bound)	查询耗时 p50（桶上界）	查詢耗時 p50（分桶上限）	クエリ遅延 p50（バケット上限）	쿼리 지연 p50(버킷 상한)	Latencia de consulta p50 (límite superior)	Latence de requête p50 (borne supérieure)	Abfragelatenz p50 (Intervallobergrenze)	Latência de consulta p50 (limite superior)
Snapshot build latency p50 (bucket upper bound)	快照构建耗时 p50（桶上界）	快照建置耗時 p50（分桶上限）	スナップショット構築遅延 p50（バケット上限）	스냅샷 생성 지연 p50(버킷 상한)	Latencia de creación p50 (límite superior)	Latence de création p50 (borne supérieure)	Erstellungslatenz p50 (Intervallobergrenze)	Latência de criação p50 (limite superior)
Snapshot wait p50 (bucket upper bound)	快照等待耗时 p50（桶上界）	快照等待耗時 p50（分桶上限）	スナップショット待機 p50（バケット上限）	스냅샷 대기 p50(버킷 상한)	Espera de instantánea p50 (límite superior)	Attente d’instantané p50 (borne supérieure)	Snapshot-Wartezeit p50 (Intervallobergrenze)	Espera de snapshot p50 (limite superior)
Indexed plans	索引计划	索引計畫	インデックスプラン	인덱스 계획	Planes indexados	Plans indexés	Indexpläne	Planos indexados
Scan plans	扫描计划	掃描計畫	スキャンプラン	스캔 계획	Planes de escaneo	Plans de parcours	Scanpläne	Planos de varredura
Mixed plans	混合计划	混合計畫	混合プラン	혼합 계획	Planes mixtos	Plans mixtes	Gemischte Pläne	Planos mistos
Unknown plans	未知计划	未知計畫	不明なプラン	알 수 없는 계획	Planes desconocidos	Plans inconnus	Unbekannte Pläne	Planos desconhecidos
Failed full builds after an incremental failure	增量失败后全量构建失败	增量失敗後全量建置失敗	増分失敗後の全体構築失敗	증분 실패 후 전체 빌드 실패	Compilaciones completas fallidas tras un fallo incremental	Reconstructions complètes échouées après un échec incrémental	Fehlgeschlagene Vollbuilds nach inkrementellem Fehler	Compilações completas malsucedidas após falha incremental
Invalid output	输出无效	輸出無效	出力が無効	잘못된 출력	Salida no válida	Sortie invalide	Ungültige Ausgabe	Saída inválida
Request failed	请求失败	請求失敗	リクエスト失敗	요청 실패	Solicitud fallida	Requête échouée	Anfrage fehlgeschlagen	Falha na solicitação
Timeout	超时	逾時	タイムアウト	시간 초과	Tiempo de espera agotado	Délai dépassé	Zeitüberschreitung	Tempo esgotado
Output truncated	输出被截断	輸出遭截斷	出力が切り詰められた	출력이 잘림	Salida truncada	Sortie tronquée	Ausgabe gekürzt	Saída truncada
Reasoning only	仅输出思考过程	僅輸出思考過程	思考のみ出力	추론만 출력됨	Solo razonamiento	Raisonnement uniquement	Nur Denkprozess	Apenas raciocínio
Empty response	空响应	空回應	空の応答	빈 응답	Respuesta vacía	Réponse vide	Leere Antwort	Resposta vazia
Oversized output	输出超限	輸出超限	出力サイズ超過	출력 크기 초과	Salida demasiado grande	Sortie trop volumineuse	Ausgabe zu groß	Saída muito grande
Duplicate JSON key	重复 JSON 键	重複 JSON 鍵	JSON キーの重複	중복 JSON 키	Clave JSON duplicada	Clé JSON en double	Doppelter JSON-Schlüssel	Chave JSON duplicada
Partial coverage	部分覆盖	部分覆蓋	部分的なカバレッジ	부분 적용	Cobertura parcial	Couverture partielle	Teilweise Abdeckung	Cobertura parcial
Invalid JSON	JSON 无效	JSON 無效	無効な JSON	잘못된 JSON	JSON no válido	JSON invalide	Ungültiges JSON	JSON inválido
Schema mismatch	结构不匹配	結構不相符	スキーマ不一致	스키마 불일치	Esquema no compatible	Schéma non conforme	Schemaabweichung	Esquema incompatível
Invalid reference	引用或约束无效	引用或約束無效	参照または制約が無効	잘못된 참조 또는 제약	Referencia no válida	Référence invalide	Ungültige Referenz	Referência inválida
Input	输入	輸入	入力	입력	Entrada	Entrée	Eingabe	Entrada
Output	输出	輸出	出力	출력	Salida	Sortie	Ausgabe	Saída
`;
}
