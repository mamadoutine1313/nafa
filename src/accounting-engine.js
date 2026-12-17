/**
 * Moteur de règles déterministes SYSCOHADA révisé - Version Haute Précision NLP pour TPE/PME
 * 
 * Principes stricts :
 * - L'IA traduit, le code calcule
 * - Normalisation stricte sans accents
 * - Aucun ancrage regex en début de phrase
 * - Montants calculés et vérifiés par le code
 * - Support étendu du langage naturel, du français commercial d'Afrique de l'Ouest (Sénégal/OHADA)
 *   (Woyofal, Tiak-tiak, Jakarta, Wave, Orange Money, Pass internet, etc.)
 * - Traitement des nombres en chiffres, en lettres (« cent mille », « 2 millions », « 50k »)
 */

export class AccountingEngine {
  /**
   * Normalise le texte en minuscules, sans accents, apostrophes et tirets gérés proprement
   * @param {string} text 
   * @returns {string}
   */
  normalize(text) {
    if (!text || typeof text !== 'string') return '';
    let norm = text
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '') // Retrait des diacritiques
      .toLowerCase()
      .replace(/['’]/g, ' ')           // Apostrophes remplacées par des espaces
      .replace(/[-_]/g, ' ')           // Tirets remplacés par des espaces (ex: tiak-tiak -> tiak tiak)
      .replace(/[\r\n\t]+/g, ' ')
      .trim();

    // Remplacement des nombres en lettres fréquents (français commercial TPE/PME)
    norm = this.convertNumberWords(norm);

    return norm;
  }

  /**
   * Convertit les nombres en lettres et notations mixtes (ex: "50 mille", "2 millions", "cent mille")
   * @param {string} str 
   * @returns {string}
   */
  convertNumberWords(str) {
    let s = str;

    // 1. Notations mixtes : "50 mille" -> "50000", "2 millions" -> "2000000"
    s = s.replace(/(\d+(?:[.,]\d+)?)\s*(?:mille)\b/gi, (m, g1) => {
      const val = Math.round(parseFloat(g1.replace(',', '.')) * 1000);
      return String(val);
    });

    s = s.replace(/(\d+(?:[.,]\d+)?)\s*(?:millions?)\b/gi, (m, g1) => {
      const val = Math.round(parseFloat(g1.replace(',', '.')) * 1000000);
      return String(val);
    });

    // 2. Expressions de nombres en lettres courantes
    const numberWordsMap = [
      { regex: /\bcinq\s+millions\b/gi, val: '5000000' },
      { regex: /\btrois\s+millions\b/gi, val: '3000000' },
      { regex: /\bdeux\s+millions\b/gi, val: '2000000' },
      { regex: /\bun\s+million\b/gi, val: '1000000' },
      { regex: /\bcinq\s+cent\s+mille\b/gi, val: '500000' },
      { regex: /\bquatre\s+cent\s+mille\b/gi, val: '400000' },
      { regex: /\btrois\s+cent\s+mille\b/gi, val: '300000' },
      { regex: /\bdeux\s+cent\s+cinquante\s+mille\b/gi, val: '250000' },
      { regex: /\bdeux\s+cent\s+mille\b/gi, val: '200000' },
      { regex: /\bcent\s+cinquante\s+mille\b/gi, val: '150000' },
      { regex: /\bcent\s+mille\b/gi, val: '100000' },
      { regex: /\bquatre\s+vingt\s+dix\s+mille\b/gi, val: '90000' },
      { regex: /\bquatre\s+vingt\s+mille\b/gi, val: '80000' },
      { regex: /\bsoixante\s+dix\s+mille\b/gi, val: '70000' },
      { regex: /\bsoixante\s+mille\b/gi, val: '60000' },
      { regex: /\bcinquante\s+mille\b/gi, val: '50000' },
      { regex: /\bquarante\s+mille\b/gi, val: '40000' },
      { regex: /\btrente\s+cinq\s+mille\b/gi, val: '35000' },
      { regex: /\btrente\s+mille\b/gi, val: '30000' },
      { regex: /\bvingt\s+cinq\s+mille\b/gi, val: '25000' },
      { regex: /\bvingt\s+mille\b/gi, val: '20000' },
      { regex: /\bquinze\s+mille\b/gi, val: '15000' },
      { regex: /\bdix\s+mille\b/gi, val: '10000' },
      { regex: /\bcinq\s+mille\b/gi, val: '5000' }
    ];

    for (const item of numberWordsMap) {
      s = s.replace(item.regex, item.val);
    }

    return s;
  }

  /**
   * Extrait le montant selon les règles imposées :
   * - Accepte 45000, 45 000, 45.000, 45,5, 45k, 1.5m, avec ou sans FCFA, F, frs
   * - Si plusieurs nombres, préférer celui suivi de FCFA ; sinon le plus grand
   * - Ne pas fusionner deux nombres séparés par un mot (« 2 sacs 30000 » ne devient pas 230000)
   * - Montant nul ou absent => non reconnu (null)
   * @param {string} normalizedText 
   * @returns {number|null}
   */
  extractAmount(normalizedText) {
    if (!normalizedText) return null;

    // Détection de tous les candidats numériques
    // 1. Notation million 'm' (ex: 1.5m, 2m)
    // 2. Notation millier 'k' (ex: 45k, 45.5k, 45,5k, 150k)
    // 3. Séparateur de milliers par espace (ex: 45 000, 120 000)
    // 4. Séparateur de milliers par point (ex: 45.000, 120.000)
    // 5. Décimale par virgule (ex: 45,5)
    // 6. Entier standard (ex: 45000, 2, 8000)
    const candidateRegex = /\b(\d+(?:[.,]\d+)?)\s*m\b|\b(\d+(?:[.,]\d+)?)\s*k\b|\b(\d{1,3}(?: \d{3})+)\b|\b(\d{1,3}(?:\.\d{3})+)\b|\b(\d+,\d+)\b|\b(\d+)\b/gi;
    
    const candidates = [];
    let match;

    while ((match = candidateRegex.exec(normalizedText)) !== null) {
      const matchIndex = match.index;
      const matchLength = match[0].length;
      let rawVal = match[0];
      let numVal = 0;

      if (match[1] !== undefined) {
        // Notation 'm' (ex: 1.5m => 1500000)
        numVal = parseFloat(match[1].replace(',', '.')) * 1000000;
      } else if (match[2] !== undefined) {
        // Notation 'k' (ex: 45k => 45000)
        numVal = parseFloat(match[2].replace(',', '.')) * 1000;
      } else if (match[3] !== undefined) {
        // Espace séparateur de milliers (ex: 45 000 => 45000)
        numVal = parseFloat(match[3].replace(/\s+/g, ''));
      } else if (match[4] !== undefined) {
        // Point séparateur de milliers (ex: 45.000 => 45000)
        numVal = parseFloat(match[4].replace(/\./g, ''));
      } else if (match[5] !== undefined) {
        // Virgule décimale (ex: 45,5 => 45.5)
        numVal = parseFloat(match[5].replace(',', '.'));
      } else if (match[6] !== undefined) {
        // Entier standard (ex: 45000 ou 2)
        numVal = parseFloat(match[6]);
      }

      if (!Number.isFinite(numVal) || numVal <= 0) {
        continue;
      }

      // Vérifier si le nombre est suivi d'un indicateur de devise FCFA / F / frs / cfa
      const afterText = normalizedText.slice(matchIndex + matchLength).trimStart();
      const hasCurrency = /^(fcfa|cfa|frs|francs|f\b)/i.test(afterText);

      candidates.push({
        value: numVal,
        hasCurrency,
        index: matchIndex,
        raw: rawVal
      });
    }

    if (candidates.length === 0) {
      return null;
    }

    // Règle : Si plusieurs nombres, préférer celui suivi de FCFA ; sinon le plus grand
    const currencyCandidates = candidates.filter(c => c.hasCurrency);
    if (currencyCandidates.length > 0) {
      currencyCandidates.sort((a, b) => b.value - a.value);
      return currencyCandidates[0].value;
    }

    // Sinon le plus grand de tous les candidats (permet de capturer le montant total vs les quantités ex: "2 sacs 30000")
    candidates.sort((a, b) => b.value - a.value);
    return candidates[0].value;
  }

  /**
   * Analyse le message et applique les règles SYSCOHADA avec haute tolérance au langage naturel
   * Version sous-comptes : imputation précise sur les comptes divisionnaires SYSCOHADA révisé
   * @param {string} message 
   * @returns {Object}
   */
  processRules(message) {
    if (!message || typeof message !== 'string') {
      return { matched: false };
    }

    const norm = this.normalize(message);
    if (!norm) {
      return { matched: false };
    }

    // 1. Extraction du montant
    const montant = this.extractAmount(norm);
    if (montant === null || montant <= 0) {
      return { matched: false };
    }

    // 2. Détection du mode de paiement (3 voies : mobile money / banque / espèces)
    const hasMobileMoney = /\b(wave|orange money|om\b|free money|mobile money)\b/.test(norm);
    const hasBankTransfer = /\b(virement|banque|cheque|bancaire|compte bancaire)\b/.test(norm);
    const hasCash = /\b(cash|especes|main|comptant|liquide)\b/.test(norm);
    const hasCredit = /\b(credit fournisseur|a credit|credit client|a terme)\b/.test(norm);

    let defaultTreasury = '5711'; // Caisse principale par défaut
    let moyen = 'especes';
    let confiance = 0.85;

    if (hasMobileMoney) {
      defaultTreasury = '5212'; // Banque mobile money (Wave/OM)
      moyen = 'virement';
      confiance = 0.97;
    } else if (hasBankTransfer) {
      defaultTreasury = '5211'; // Banque compte courant
      moyen = 'virement';
      confiance = 0.97;
    } else if (hasCash) {
      defaultTreasury = '5711';
      moyen = 'especes';
      confiance = 0.97;
    } else if (hasCredit) {
      moyen = 'credit';
      confiance = 0.97;
    }

    // -------------------------------------------------------------
    // RÈGLES DE HAUTE PRIORITÉ : FINANCEMENTS & EMPRUNTS (1621, 1012, 1042)
    // À évaluer AVANT les ventes pour ne pas être confondu avec "reçu" ou "virement"
    // -------------------------------------------------------------

    // Emprunt bancaire reçu / prêt obtenu
    if (/\b(pret|emprunt|credit)\s+bancaire\b|\bobtenu\s+(un\s+)?(pret|emprunt|credit)\b|\b(pret|emprunt)\s+(de\s+\d+|bancaire)/.test(norm) &&
        !/\bremboursement\b/.test(norm) &&
        !/\binterets?\b/.test(norm)) {
      return {
        matched: true,
        type: 'emprunt',
        montant,
        devise: 'FCFA',
        moyen: 'virement',
        compte_debit: '5211',
        compte_credit: '1621',
        libelle: `Encaissement emprunt bancaire - ${montant} FCFA`,
        confiance: 0.98,
        source: 'deterministic-rules',
        rule_matched: 'emprunt-bancaire-recu'
      };
    }

    // Remboursement d'emprunt bancaire
    if (/\bremboursement\s+(du\s+)?(pret|emprunt|credit)\s+bancaire\b|\brembourse\s+(pret|emprunt)\b/.test(norm)) {
      return {
        matched: true,
        type: 'emprunt',
        montant,
        devise: 'FCFA',
        moyen: 'virement',
        compte_debit: '1621',
        compte_credit: '5211',
        libelle: `Remboursement emprunt bancaire - ${montant} FCFA`,
        confiance: 0.98,
        source: 'deterministic-rules',
        rule_matched: 'remboursement-emprunt'
      };
    }

    // Intérêts bancaires et des emprunts
    if (/\b(interets?\s+(pret|emprunt|credit|bancaires?)|interets?\s+(du\s+|de\s+|d\s+)?(pret|emprunt|credit|bancaires?)|agios\s+et\s+interets)\b/.test(norm)) {
      return {
        matched: true,
        type: 'charge',
        montant,
        devise: 'FCFA',
        moyen: 'virement',
        compte_debit: '6711',
        compte_credit: '5211',
        libelle: `Interets des emprunts bancaires - ${montant} FCFA`,
        confiance: 0.98,
        source: 'deterministic-rules',
        rule_matched: 'charge-interets-emprunt'
      };
    }

    // Apport de capital / investissement personnel
    if (/\b(apport\s+(de\s+|en\s+)?capital|apport\s+personnel|capital\s+social|investissement\s+capital)\b/.test(norm)) {
      return {
        matched: true,
        type: 'capital',
        montant,
        devise: 'FCFA',
        moyen,
        compte_debit: defaultTreasury,
        compte_credit: '1012',
        libelle: `Apport de capital - ${montant} FCFA`,
        confiance,
        source: 'deterministic-rules',
        rule_matched: 'apport-capital'
      };
    }

    // Retrait personnel / Prélèvement de l'exploitant
    if (/\b(retrait\s+personnel|prelevement\s+personnel|retrait\s+exploitant|prelevement\s+(de\s+l\s+|du\s+)?exploitant|prelevement\s+patron)\b/.test(norm)) {
      return {
        matched: true,
        type: 'capital',
        montant,
        devise: 'FCFA',
        moyen,
        compte_debit: '1042',
        compte_credit: defaultTreasury,
        libelle: `Prelevement de l exploitant - ${montant} FCFA`,
        confiance,
        source: 'deterministic-rules',
        rule_matched: 'retrait-exploitant'
      };
    }

    // -------------------------------------------------------------
    // RÈGLES DE HAUTE PRIORITÉ : FOURNISSEURS, CLIENTS, TIERS (4011, 4111, 4221)
    // -------------------------------------------------------------

    // Règlement fournisseur
    if (/\b(regle|paiement|reglement)\s+fournisseur\b|\bpaye\s+fournisseur\b/.test(norm)) {
      return {
        matched: true,
        type: 'achat',
        montant,
        devise: 'FCFA',
        moyen,
        compte_debit: '4011',
        compte_credit: defaultTreasury,
        libelle: `Reglement fournisseur - ${montant} FCFA`,
        confiance,
        source: 'deterministic-rules',
        rule_matched: 'reglement-fournisseur'
      };
    }

    // Règlements de créance client (dette antérieure, reliquat soldé)
    if (/\b(regle|reglement|paye|recouvrement|solde|solder|verse)\s+(sa\s+|le\s+|son\s+)?(dette|creance|reliquat|facture anterieure)\b|\b(client\s+.*(paye|solde)\s+(sa|son)\s+(dette|reliquat))\b/.test(norm)) {
      return {
        matched: true,
        type: 'reglement_client',
        montant,
        devise: 'FCFA',
        moyen,
        compte_debit: defaultTreasury,
        compte_credit: '4111',
        libelle: `Reglement creance client - ${montant} FCFA`,
        confiance,
        source: 'deterministic-rules',
        rule_matched: 'reglement-creance-client'
      };
    }

    // Avances et acomptes sur salaire (À ÉVALUER AVANT LES SALAIRES 6411)
    if (/\b(avance|acompte)\s+(de\s+\d+\s+)?(sur\s+)?(le\s+)?salaire\b/.test(norm)) {
      return {
        matched: true,
        type: 'charge',
        montant,
        devise: 'FCFA',
        moyen,
        compte_debit: '4221',
        compte_credit: defaultTreasury,
        libelle: `Avance sur salaire - ${montant} FCFA`,
        confiance,
        source: 'deterministic-rules',
        rule_matched: 'avance-salaire'
      };
    }

    // -------------------------------------------------------------
    // FRAIS BANCAIRES & COMMISSIONS MOBILE MONEY (6311 / 6312)
    // À évaluer AVANT les transferts de trésorerie pour ne pas confondre avec "retrait"
    // -------------------------------------------------------------

    // Commissions mobile money (Wave/OM)
    if (/\b(frais\s+(de\s+)?(wave|orange money|om)|commissions?\s+(wave|om|orange money))\b/.test(norm)) {
      return {
        matched: true,
        type: 'charge',
        montant,
        devise: 'FCFA',
        moyen: 'virement',
        compte_debit: '6312',
        compte_credit: '5212',
        libelle: `Commissions mobile money (Wave/OM) - ${montant} FCFA`,
        confiance: 0.98,
        source: 'deterministic-rules',
        rule_matched: 'charge-commissions-mobile-money'
      };
    }

    // Frais bancaires classiques
    if (/\b(frais\s+(bancaires?|de\s+banque)|frais\s+(de\s+)?(transfert|retrait|tenue de compte)|agios|commissions?\s+bancaires?)\b/.test(norm)) {
      return {
        matched: true,
        type: 'charge',
        montant,
        devise: 'FCFA',
        moyen: 'virement',
        compte_debit: '6311',
        compte_credit: '5211',
        libelle: `Frais bancaires - ${montant} FCFA`,
        confiance: 0.98,
        source: 'deterministic-rules',
        rule_matched: 'charge-frais-bancaires'
      };
    }

    // -------------------------------------------------------------
    // RÈGLES DE TRÉSORERIE INTERNE (Caisse <-> Banque / Mobile Money)
    // -------------------------------------------------------------

    // Retrait banque/wave pour alimenter caisse (SANS mot "frais")
    if (!/\bfrais\b/.test(norm) && (
        /\b(retrait|alimente|alimentation|approvisionnement)\s+(de\s+la\s+banque|du\s+compte|banque|wave|orange money)\s+(pour\s+|vers\s+)?(caisse|especes)?\b/.test(norm) ||
        (/\bretrait\s+(banque|wave)\b/.test(norm) && /\bcaisse\b/.test(norm))
    )) {
      return {
        matched: true,
        type: 'tresorerie',
        montant,
        devise: 'FCFA',
        moyen: 'virement',
        compte_debit: '5711',
        compte_credit: '5211',
        libelle: `Alimentation caisse par retrait banque/mobile - ${montant} FCFA`,
        confiance: 0.98,
        source: 'deterministic-rules',
        rule_matched: 'tresorerie-banque-vers-caisse'
      };
    }

    // Dépôt espèces en banque / versement caisse vers banque ou Wave
    if (/\b(depot|versement)\s+(especes?\s+)?(a\s+la\s+banque|en\s+banque|sur\s+compte|vers\s+banque|sur\s+wave)\b|\bversement\s+banque\b|\bdepot\s+en\s+banque\b/.test(norm)) {
      return {
        matched: true,
        type: 'tresorerie',
        montant,
        devise: 'FCFA',
        moyen: 'virement',
        compte_debit: '5211',
        compte_credit: '5711',
        libelle: `Versement especes en banque - ${montant} FCFA`,
        confiance: 0.98,
        source: 'deterministic-rules',
        rule_matched: 'tresorerie-caisse-vers-banque'
      };
    }

    // Transfert caisse vers Wave / OM
    if (/\b(transfert|recharge)\s+(caisse\s+vers\s+(wave|orange money|om)|vers\s+(wave|orange money))\b/.test(norm)) {
      return {
        matched: true,
        type: 'tresorerie',
        montant,
        devise: 'FCFA',
        moyen: 'virement',
        compte_debit: '5212',
        compte_credit: '5711',
        libelle: `Transfert caisse vers mobile money - ${montant} FCFA`,
        confiance: 0.98,
        source: 'deterministic-rules',
        rule_matched: 'tresorerie-caisse-vers-mobile-money'
      };
    }

    // Revenus locatifs reçus (sous-location)
    if (/\b(recu|encaisse|encaissement)\s+(le\s+)?loyer\s+(de\s+la\s+)?sous\s*location\b|\bloyer\s+sous\s*location\s+recu\b/.test(norm)) {
      return {
        matched: true,
        type: 'produit',
        montant,
        devise: 'FCFA',
        moyen,
        compte_debit: defaultTreasury,
        compte_credit: '7541',
        libelle: `Revenus de sous-location - ${montant} FCFA`,
        confiance,
        source: 'deterministic-rules',
        rule_matched: 'produit-sous-location'
      };
    }

    // -------------------------------------------------------------
    // CHARGES OPÉRATIONNELLES SPÉCIFIQUES (Eau / Électricité / Télécom / Transport)
    // -------------------------------------------------------------

    // Eau (Sen'Eau, SDE, facture d'eau) → 60531
    if (/\b(sen eau|sde|facture d eau|eau du robinet)\b/.test(norm)) {
      return {
        matched: true,
        type: 'charge',
        montant,
        devise: 'FCFA',
        moyen,
        compte_debit: '60531',
        compte_credit: defaultTreasury,
        libelle: `Eau (SenEau/SDE) - ${montant} FCFA`,
        confiance: 0.98,
        source: 'deterministic-rules',
        rule_matched: 'charge-eau'
      };
    }

    // Senelec est aussi un nom de client/fournisseur : une mention électrique précise
    // est requise, pas seulement le nom ou le mot générique « facture ».
    const senelecElectricityContext = /\bsenelec\b/.test(norm) &&
      /\b(electricite|woyofal|compteur|recharge|prepayee|energie)\b/.test(norm);
    // Électricité & énergie prépayée (WOYOFAL, facture ou compteur Senelec) → 60532
    if (/\b(woyofal|electricite|facture d electricite|compteur woyofal)\b/.test(norm) || senelecElectricityContext) {
      return {
        matched: true,
        type: 'charge',
        montant,
        devise: 'FCFA',
        moyen,
        compte_debit: '60532',
        compte_credit: defaultTreasury,
        libelle: `Electricite (Woyofal/Senelec) - ${montant} FCFA`,
        confiance: 0.98,
        source: 'deterministic-rules',
        rule_matched: 'charge-electricite'
      };
    }

    // Carburant : carburant/essence/gasoil/station Total/Shell/Ola → 60511
    if (/\b(carburant|essence|gasoil|gazole|station total|station shell|station ola|station elton)\b/.test(norm)) {
      return {
        matched: true,
        type: 'charge',
        montant,
        devise: 'FCFA',
        moyen,
        compte_debit: '60511',
        compte_credit: defaultTreasury,
        libelle: `Carburant vehicules - ${montant} FCFA`,
        confiance,
        source: 'deterministic-rules',
        rule_matched: 'charge-carburant'
      };
    }

    // Internet et abonnements data → 6262 (à évaluer AVANT téléphone)
    if (/\b(internet|wifi|fibre|box orange|box free|pass internet|forfait internet)\b/.test(norm)) {
      return {
        matched: true,
        type: 'charge',
        montant,
        devise: 'FCFA',
        moyen,
        compte_debit: '6262',
        compte_credit: defaultTreasury,
        libelle: `Internet et abonnements data - ${montant} FCFA`,
        confiance,
        source: 'deterministic-rules',
        rule_matched: 'charge-internet'
      };
    }

    // Téléphone et télécommunications → 6261
    if (/\b(telephone|recharge|sms|tel|forfait|credit d appel)\b/.test(norm)) {
      return {
        matched: true,
        type: 'charge',
        montant,
        devise: 'FCFA',
        moyen,
        compte_debit: '6261',
        compte_credit: defaultTreasury,
        libelle: `Telephone et telecommunications - ${montant} FCFA`,
        confiance,
        source: 'deterministic-rules',
        rule_matched: 'charge-telecom'
      };
    }

    // -------------------------------------------------------------
    // IMMOBILISATIONS (CLASSE 2) – avec sous-comptes précis
    // À évaluer AVANT les charges de transport pour ne pas confondre "Achat moto livraison"
    // -------------------------------------------------------------

    // Matériel de transport deux roues (moto, jakarta, scooter, tricycle) → 2452
    if (/\b(moto|jakarta|djakarta|scooter|tricycle)\b/.test(norm) &&
        /\b(achat|achete|acquisition)\b/.test(norm)) {
      const compte_credit = hasCredit ? '4011' : defaultTreasury;
      return {
        matched: true,
        type: 'immobilisation',
        montant,
        devise: 'FCFA',
        moyen,
        compte_debit: '2452',
        compte_credit,
        libelle: `Acquisition materiel de transport deux roues - ${montant} FCFA`,
        confiance,
        source: 'deterministic-rules',
        rule_matched: 'immobilisation-transport-deux-roues'
      };
    }

    // Matériel automobile (camionnette, voiture, véhicule) → 2451
    if (/\b(camionnette|voiture|vehicule)\b/.test(norm) &&
        /\b(achat|achete|acquisition)\b/.test(norm)) {
      const compte_credit = hasCredit ? '4011' : defaultTreasury;
      return {
        matched: true,
        type: 'immobilisation',
        montant,
        devise: 'FCFA',
        moyen,
        compte_debit: '2451',
        compte_credit,
        libelle: `Acquisition materiel automobile - ${montant} FCFA`,
        confiance,
        source: 'deterministic-rules',
        rule_matched: 'immobilisation-transport-auto'
      };
    }

    // Matériel informatique (ordinateur, smartphone, imprimante, tablette) → 2443
    if (/\b(ordinateur|laptop|pc|imprimante|smartphone|telephone de service|tablette)\b/.test(norm) &&
        /\b(achat|achete|acquisition)\b/.test(norm)) {
      const compte_credit = hasCredit ? '4011' : defaultTreasury;
      return {
        matched: true,
        type: 'immobilisation',
        montant,
        devise: 'FCFA',
        moyen,
        compte_debit: '2443',
        compte_credit,
        libelle: `Acquisition materiel informatique - ${montant} FCFA`,
        confiance,
        source: 'deterministic-rules',
        rule_matched: 'immobilisation-informatique'
      };
    }

    // Mobilier de bureau (étagères, fauteuil, chaises, table) → 2441
    if (/\b(mobilier|etagere|etageres|fauteuil|chaises?|table)\b/.test(norm) &&
        /\b(achat|achete|acquisition)\b/.test(norm)) {
      const compte_credit = hasCredit ? '4011' : defaultTreasury;
      return {
        matched: true,
        type: 'immobilisation',
        montant,
        devise: 'FCFA',
        moyen,
        compte_debit: '2441',
        compte_credit,
        libelle: `Acquisition mobilier de bureau - ${montant} FCFA`,
        confiance,
        source: 'deterministic-rules',
        rule_matched: 'immobilisation-mobilier'
      };
    }

    // Matériel et outillage (machine à coudre, groupe électrogène, congélateur, four) → 2411
    if (/\b(machine a coudre|groupe electrogene|congelateur|refrigerateur|frigo|four industriel|balance electronique|outillage)\b/.test(norm) &&
        /\b(achat|achete|acquisition)\b/.test(norm)) {
      const compte_credit = hasCredit ? '4011' : defaultTreasury;
      return {
        matched: true,
        type: 'immobilisation',
        montant,
        devise: 'FCFA',
        moyen,
        compte_debit: '2411',
        compte_credit,
        libelle: `Acquisition materiel et outillage - ${montant} FCFA`,
        confiance,
        source: 'deterministic-rules',
        rule_matched: 'immobilisation-outillage'
      };
    }

    // Transports, livraisons, Tiak-tiak, taxi → 6241
    if (/\b(transport|transports|livraison|livraisons|tiak\s*tiak|yango|heetch|taxi|peage|car rapide|coursier|courses? taxi)\b/.test(norm)) {
      return {
        matched: true,
        type: 'charge',
        montant,
        devise: 'FCFA',
        moyen,
        compte_debit: '6241',
        compte_credit: defaultTreasury,
        libelle: `Transport de marchandises et livraisons - ${montant} FCFA`,
        confiance,
        source: 'deterministic-rules',
        rule_matched: 'charge-transport'
      };
    }

    // Restauration d'équipe, repas, pause café, thé/ataya, pourboire & aumône → 6283
    if (/\b(repas|dejeuner|restauration|pause cafe|the|ataya|nourriture|repas de midi|pourboire|aumone|sarax|don)\b/.test(norm)) {
      return {
        matched: true,
        type: 'charge',
        montant,
        devise: 'FCFA',
        moyen,
        compte_debit: '6283',
        compte_credit: defaultTreasury,
        libelle: `Charges diverses restauration et dons - ${montant} FCFA`,
        confiance,
        source: 'deterministic-rules',
        rule_matched: 'charge-repas-restauration'
      };
    }

    // Entretien et réparations → 6151
    if (/\b(reparation|reparations|entretien|depannage|electricien|plombier|mecanicien|vidange|revision moto|revision vehicule|clim|climatiseur)\b/.test(norm)) {
      return {
        matched: true,
        type: 'charge',
        montant,
        devise: 'FCFA',
        moyen,
        compte_debit: '6151',
        compte_credit: defaultTreasury,
        libelle: `Entretien et reparations - ${montant} FCFA`,
        confiance,
        source: 'deterministic-rules',
        rule_matched: 'charge-entretien'
      };
    }

    // Gardiennage et sécurité → 6281
    if (/\b(gardiennage|gardien|vigile|securite)\b/.test(norm)) {
      return {
        matched: true,
        type: 'charge',
        montant,
        devise: 'FCFA',
        moyen,
        compte_debit: '6281',
        compte_credit: defaultTreasury,
        libelle: `Gardiennage et securite - ${montant} FCFA`,
        confiance,
        source: 'deterministic-rules',
        rule_matched: 'charge-gardiennage'
      };
    }

    // Nettoyage et entretien locaux → 6282
    if (/\b(nettoyage|femme de menage|entretien locaux|balai|produits d entretien)\b/.test(norm)) {
      return {
        matched: true,
        type: 'charge',
        montant,
        devise: 'FCFA',
        moyen,
        compte_debit: '6282',
        compte_credit: defaultTreasury,
        libelle: `Nettoyage et entretien locaux - ${montant} FCFA`,
        confiance,
        source: 'deterministic-rules',
        rule_matched: 'charge-nettoyage'
      };
    }

    // Publicité, marketing, flyers, enseignes → 6271
    if (/\b(publicite|pub|facebook\s+ads|sponsorisation|sponsorise|flyers|affiches|enseigne\s+publicitaire|marketing|promo)\b/.test(norm)) {
      return {
        matched: true,
        type: 'charge',
        montant,
        devise: 'FCFA',
        moyen,
        compte_debit: '6271',
        compte_credit: defaultTreasury,
        libelle: `Publicite et annonces - ${montant} FCFA`,
        confiance,
        source: 'deterministic-rules',
        rule_matched: 'charge-publicite'
      };
    }

    // Loyers boutique/magasin → 6131
    if (/\b(loyer|loyers|location\s+(du\s+)?(local|magasin|boutique))\b/.test(norm)) {
      return {
        matched: true,
        type: 'charge',
        montant,
        devise: 'FCFA',
        moyen,
        compte_debit: '6131',
        compte_credit: defaultTreasury,
        libelle: `Loyers boutique/magasin - ${montant} FCFA`,
        confiance,
        source: 'deterministic-rules',
        rule_matched: 'charge-loyer'
      };
    }

    // Salaires et appointements → 6411
    if (/\b(salaire|salaires|paie|employe|employes|ouvrier|ouvriers|personnel)\b/.test(norm)) {
      return {
        matched: true,
        type: 'charge',
        montant,
        devise: 'FCFA',
        moyen,
        compte_debit: '6411',
        compte_credit: defaultTreasury,
        libelle: `Salaires et appointements - ${montant} FCFA`,
        confiance,
        source: 'deterministic-rules',
        rule_matched: 'charge-salaire'
      };
    }

    // Honoraires juridiques (avocat, notaire, juriste) → 6222
    if (/\b(avocat|notaire|juriste)\b/.test(norm)) {
      return {
        matched: true,
        type: 'charge',
        montant,
        devise: 'FCFA',
        moyen,
        compte_debit: '6222',
        compte_credit: defaultTreasury,
        libelle: `Honoraires juridiques - ${montant} FCFA`,
        confiance,
        source: 'deterministic-rules',
        rule_matched: 'charge-honoraires-juridiques'
      };
    }

    // Honoraires comptables et autres intermédiaires → 6221
    if (/\b(honoraires?|comptable|expert comptable|consultant|courtier)\b/.test(norm)) {
      return {
        matched: true,
        type: 'charge',
        montant,
        devise: 'FCFA',
        moyen,
        compte_debit: '6221',
        compte_credit: defaultTreasury,
        libelle: `Honoraires comptables - ${montant} FCFA`,
        confiance,
        source: 'deterministic-rules',
        rule_matched: 'charge-honoraires-comptables'
      };
    }

    // Assurance véhicule → 6252
    if (/\b(assurance\s+(vehicule|moto|voiture|auto|transport))\b/.test(norm)) {
      return {
        matched: true,
        type: 'charge',
        montant,
        devise: 'FCFA',
        moyen,
        compte_debit: '6252',
        compte_credit: defaultTreasury,
        libelle: `Assurance vehicule - ${montant} FCFA`,
        confiance,
        source: 'deterministic-rules',
        rule_matched: 'charge-assurance-vehicule'
      };
    }

    // Assurance locaux / boutique / incendie → 6251
    if (/\b(assurance|assurances|prime d assurance)\b/.test(norm)) {
      return {
        matched: true,
        type: 'charge',
        montant,
        devise: 'FCFA',
        moyen,
        compte_debit: '6251',
        compte_credit: defaultTreasury,
        libelle: `Assurance locaux - ${montant} FCFA`,
        confiance,
        source: 'deterministic-rules',
        rule_matched: 'charge-assurance-locaux'
      };
    }

    // Patente et impôt synthétique → 6461
    if (/\b(patente|impot\s+synthetique|impots?)\b/.test(norm)) {
      return {
        matched: true,
        type: 'charge',
        montant,
        devise: 'FCFA',
        moyen,
        compte_debit: '6461',
        compte_credit: defaultTreasury,
        libelle: `Patente et impots - ${montant} FCFA`,
        confiance,
        source: 'deterministic-rules',
        rule_matched: 'charge-patente'
      };
    }

    // Taxes communales et municipales → 6462
    if (/\b(taxe\s+municipale|taxe\s+de\s+voirie|taxes\s+mairie|vignette|mairie)\b/.test(norm)) {
      return {
        matched: true,
        type: 'charge',
        montant,
        devise: 'FCFA',
        moyen,
        compte_debit: '6462',
        compte_credit: defaultTreasury,
        libelle: `Taxes communales et municipales - ${montant} FCFA`,
        confiance,
        source: 'deterministic-rules',
        rule_matched: 'charge-taxes-municipales'
      };
    }

    // -------------------------------------------------------------
    // VENTES & PRODUITS (CLASSE 7) – avec sous-comptes 7011/7061/7062/7063
    // -------------------------------------------------------------
    const isVente = /\b(vendu|vente|ventes|encaisse|encaissement|recu|recette|recettes|rentre|rentree|chiffre d affaires?|ca du jour|ca de|acompte client)\b/.test(norm);
    if (isVente) {
      // Déterminer le sous-compte de produit précis
      const isCouture = /\b(couture|boubou|confection)\b/.test(norm);
      const isReparation = /\b(reparation)\b/.test(norm);
      const isPrestation = /\b(prestation|prestations|service|services|coiffure|consultation)\b/.test(norm) || isCouture || isReparation;

      let compte_credit;
      let libelleType;
      if (isCouture) {
        compte_credit = '7061';
        libelleType = 'Prestations couture/confection';
      } else if (isReparation) {
        compte_credit = '7062';
        libelleType = 'Prestations reparation';
      } else if (isPrestation) {
        compte_credit = '7063';
        libelleType = 'Prestations de services';
      } else {
        compte_credit = '7011';
        libelleType = 'Vente de marchandises';
      }

      // Compte de débit : 4111 si crédit client, sinon trésorerie
      const compte_debit = hasCredit ? '4111' : defaultTreasury;

      return {
        matched: true,
        type: 'vente',
        montant,
        devise: 'FCFA',
        moyen,
        compte_debit,
        compte_credit,
        libelle: `${libelleType} - ${montant} FCFA`,
        confiance,
        source: 'deterministic-rules',
        rule_matched: isCouture ? 'vente-prestations-couture' : isReparation ? 'vente-prestations-reparation' : isPrestation ? 'vente-prestations' : 'vente-marchandises'
      };
    }

    // -------------------------------------------------------------
    // ACHATS DE MARCHANDISES & FOURNITURES (CLASSE 6) – sous-comptes
    // -------------------------------------------------------------

    // Fournitures de bureau consommables → 6041
    const hasAchatWord = /\b(achat|achete|achats)\b/.test(norm);
    const hasFournituresWord = /\b(papier|stylo|stylos|fourniture|fournitures|bureau|cahier|cahiers|encre|classeur|classeurs)\b/.test(norm);
    if (hasAchatWord && hasFournituresWord) {
      const compte_credit = hasCredit ? '4012' : defaultTreasury;
      return {
        matched: true,
        type: 'achat',
        montant,
        devise: 'FCFA',
        moyen,
        compte_debit: '6041',
        compte_credit,
        libelle: `Achat de fournitures de bureau - ${montant} FCFA`,
        confiance,
        source: 'deterministic-rules',
        rule_matched: 'achat-fournitures'
      };
    }

    // Achat de marchandises pour revente → 6011
    const isAchatMarchandises = /\b(achat|achete|achats|stock|approvisionnement|approvisionnements|reapprovisionnement)\b/.test(norm);
    if (isAchatMarchandises) {
      const compte_credit = hasCredit ? '4011' : defaultTreasury;
      return {
        matched: true,
        type: 'achat',
        montant,
        devise: 'FCFA',
        moyen,
        compte_debit: '6011',
        compte_credit,
        libelle: `Achat de marchandises - ${montant} FCFA`,
        confiance,
        source: 'deterministic-rules',
        rule_matched: 'achat-marchandises'
      };
    }

    // Si aucune règle n'a correspondu
    return { matched: false };
  }
}
