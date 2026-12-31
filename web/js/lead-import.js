// Spreadsheet clipboard parser for the Import Leads page. No files are uploaded or downloaded.
(() => {
  const clean = (value) => String(value ?? '').replace(/\u00a0/g, ' ').trim();
  const norm = (value) => clean(value).toLowerCase().replace(/[._-]+/g, ' ').replace(/\s+/g, ' ').trim();
  const splitPhones = (value) => clean(value).split(/[,;|/\n]+/).map(clean).filter(Boolean);
  const digits = (value) => String(value || '').replace(/\D/g, '');
  const normalizePhone = (value) => {
    const raw = clean(value);
    if (!raw) return '';
    const number = digits(raw);
    let normalized = '';
    if (raw.startsWith('+')) normalized = '+' + number;
    else if (number.startsWith('00')) normalized = '+' + number.slice(2);
    else if (number.length === 10) normalized = '+1' + number;
    else if (number.length === 11 && number.startsWith('1')) normalized = '+' + number;
    return /^\+[1-9]\d{6,14}$/.test(normalized) ? normalized : '';
  };
  const uniquePhones = (values) => {
    const seen = new Set();
    return values.filter((value) => {
      const d = digits(value);
      const key = d.length === 10 ? '1' + d : d.length === 11 && d.startsWith('1') ? d : d || value.toLowerCase();
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  };

  function parseGrid(source) {
    const text = String(source || '').replace(/^\uFEFF/, '').trim();
    if (!text) throw new Error('Paste your spreadsheet rows, including the header row, first.');
    const firstLine = text.split(/\r?\n/, 1)[0];
    const delimiter = (firstLine.match(/\t/g) || []).length >= (firstLine.match(/,/g) || []).length ? '\t' : ',';
    const rows = [];
    let row = [], cell = '', quoted = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch === '"') {
        if (quoted && text[i + 1] === '"') { cell += '"'; i++; }
        else quoted = !quoted;
      } else if (ch === delimiter && !quoted) {
        row.push(cell); cell = '';
      } else if ((ch === '\n' || ch === '\r') && !quoted) {
        if (ch === '\r' && text[i + 1] === '\n') i++;
        row.push(cell); rows.push(row); row = []; cell = '';
      } else cell += ch;
    }
    row.push(cell);
    if (row.some((v) => clean(v))) rows.push(row);
    if (rows.length < 2) throw new Error('The paste needs a header row and at least one lead row.');
    const width = Math.max(...rows.map((r) => r.length));
    return rows.map((r) => Array.from({ length: width }, (_, i) => r[i] ?? ''));
  }

  function classify(header) {
    const h = norm(header);
    if (!h) return null;
    if (/^(company name|company|comapny name|comapny|company\/channel|company\/channel name|channel name)$/.test(h)) return 'company_name';
    if (/^(industry|niche|nich)$/.test(h)) return 'industry';
    if (/^(location|city|state)$/.test(h)) return h;
    if (/^(website|web site|wesbite|company website|website url)$/.test(h)) return 'website';
    if (/^(linkedin|linkedin url|linkdin|linkdin url|linked in)$/.test(h)) return 'linkedin_url';
    if (/^(company number|company number\(s\)|company phone|company phone number|company phone numbers)$/.test(h)) return 'company_number';
    if (/^(owner number|owner number\(s\)|owner numbers|owner phone|owner phone number|owner phone numbers|direct number|direct phone|direct dial|direct line|apollo number|contact out number|mobile|p1 phones|p2 phones|p3 phones|number 1|number 2|number 3|phone 2|phone 3)$/.test(h)) return 'owner_number';
    if (/^(phone|phone number|phone numbers|number|phone 1|ph:? number)$/.test(h)) return 'generic_phone';
    if (/^(first name)$/.test(h)) return 'first_name';
    if (/^(last name)$/.test(h)) return 'last_name';
    if (/^(name|contact name|owner name|owners name|person 1)$/.test(h)) return 'contact_name';
    if (/^(email|email address|contact email|emails|email 1|p1 emails)$/.test(h)) return 'email';
    if (/^(lead status|status)$/.test(h)) return 'lead_status';
    if (/^(person on call|person on-call)$/.test(h)) return 'person_on_call';
    if (/^(description|call description)$/.test(h)) return 'description';
    if (/^(note|notes|comments|followup comment|follow up comment)$/.test(h)) return 'note';
    if (/^(last dialed|last dialled)$/.test(h)) return 'last_dialed';
    if (/^(follow up|follow up date|followup|followup date|next follow up|next follow-up|follow-up date)$/.test(h)) return 'next_follow_up';
    if (/^(url|link|links|linkedin link|company url)$/.test(h)) return 'generic_link';
    if (/^(do not call|dnc)$/.test(h)) return 'do_not_call';
    if (/^lead id$/.test(h)) return 'lead_id';
    return null;
  }

  const firstValue = (cells, indexes) => {
    for (const index of indexes) {
      const value = clean(cells[index]);
      if (value) return value;
    }
    return '';
  };
  const newBatchId = () => {
    if (typeof crypto === 'undefined') throw new Error('Your browser could not create a secure import ID. Reload the dashboard and try again.');
    if (crypto.randomUUID) return crypto.randomUUID();
    if (!crypto.getRandomValues) throw new Error('Your browser could not create a secure import ID. Reload the dashboard and try again.');
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  };

  function parsePastedLeads(source) {
    const grid = parseGrid(source);
    const rawHeaders = grid[0].map(clean);
    const kinds = rawHeaders.map(classify);
    const indexes = (kind) => kinds.map((k, i) => k === kind ? i : -1).filter((i) => i >= 0);
    const companyNumberIndexes = indexes('company_number');
    const genericPhoneIndexes = indexes('generic_phone');
    const ownerPhoneIndexes = indexes('owner_number');
    const primaryPhoneIndex = companyNumberIndexes[0] ?? genericPhoneIndexes[0] ?? -1;
    const secondaryGeneric = genericPhoneIndexes.filter((i) => i !== primaryPhoneIndex);
    const known = new Set(['company_name','industry','location','city','state','website','linkedin_url','company_number','owner_number','generic_phone','first_name','last_name','contact_name','email','lead_status','person_on_call','description','note','last_dialed','next_follow_up','generic_link','do_not_call','lead_id']);
    const duplicateSensitiveKinds = new Set(['company_name', 'first_name', 'last_name', 'contact_name', 'email']);
    const firstIndexByKind = new Map();
    const duplicateIndexes = new Set();
    kinds.forEach((kind, index) => {
      if (!duplicateSensitiveKinds.has(kind)) return;
      if (firstIndexByKind.has(kind)) duplicateIndexes.add(index);
      else firstIndexByKind.set(kind, index);
    });
    const customColumns = [];
    const headerOccurrences = new Map();
    rawHeaders.forEach((header, index) => {
      if (!header) return;
      const base = header.slice(0, 100);
      const occurrence = (headerOccurrences.get(base) || 0) + 1;
      headerOccurrences.set(base, occurrence);
      if (known.has(kinds[index]) && !duplicateIndexes.has(index)) return;
      customColumns.push({ index, name: occurrence === 1 ? base : `${base} (${occurrence})` });
    });
    const unmappedHeaders = customColumns.map(({ name }) => name);
    const rows = [];
    let blankRows = 0, skippedNoPhone = 0, invalidPhoneCount = 0;

    for (const cells of grid.slice(1)) {
      if (!cells.some((v) => clean(v))) { blankRows++; continue; }
      const companyName = firstValue(cells, indexes('company_name'));
      const explicitPhoneValues = primaryPhoneIndex >= 0 ? splitPhones(cells[primaryPhoneIndex]) : [];
      const companyNumber = explicitPhoneValues[0] || '';
      const ownerValues = [];
      ownerPhoneIndexes.forEach((i) => ownerValues.push(...splitPhones(cells[i])));
      companyNumberIndexes.slice(1).forEach((i) => ownerValues.push(...splitPhones(cells[i])));
      secondaryGeneric.forEach((i) => ownerValues.push(...splitPhones(cells[i])));
      ownerValues.push(...explicitPhoneValues.slice(1));

      const firstName = firstValue(cells, indexes('first_name'));
      const lastName = firstValue(cells, indexes('last_name'));
      const contactName = firstValue(cells, indexes('contact_name')) || [firstName, lastName].filter(Boolean).join(' ');
      const city = firstValue(cells, indexes('city'));
      const state = firstValue(cells, indexes('state'));
      const location = firstValue(cells, indexes('location')) || [city, state].filter(Boolean).join(', ');
      let website = firstValue(cells, indexes('website'));
      let linkedinUrl = firstValue(cells, indexes('linkedin_url'));
      for (const i of indexes('generic_link')) {
        const value = clean(cells[i]);
        if (!value) continue;
        if (/linkedin\.com/i.test(value)) linkedinUrl ||= value;
        else website ||= value;
      }
      const ownerPhones = uniquePhones(ownerValues);
      const ownerNumber = ownerPhones.join(', ');
      const sourcePhones = [companyNumber, ...ownerPhones].filter(Boolean);
      invalidPhoneCount += sourcePhones.filter((number) => !normalizePhone(number)).length;
      if (!sourcePhones.some((number) => normalizePhone(number))) { skippedNoPhone++; continue; }
      const fields = {
        company_name: companyName,
        industry: firstValue(cells, indexes('industry')),
        location,
        website,
        linkedin_url: linkedinUrl,
        company_number: companyNumber,
        owner_number: ownerNumber,
        contact_name: contactName,
        email: firstValue(cells, indexes('email')),
        lead_status: firstValue(cells, indexes('lead_status')),
        person_on_call: firstValue(cells, indexes('person_on_call')),
        description: firstValue(cells, indexes('description')),
        note: firstValue(cells, indexes('note')),
        last_dialed: firstValue(cells, indexes('last_dialed')),
        next_follow_up: firstValue(cells, indexes('next_follow_up')),
        do_not_call: firstValue(cells, indexes('do_not_call')),
      };
      if (customColumns.length || indexes('city').length || indexes('state').length) {
        fields.custom_fields = Object.fromEntries(customColumns.map(({ index, name }) => [name, clean(cells[index])]));
        if (indexes('city').length) fields.custom_fields.City = city;
        if (indexes('state').length) fields.custom_fields.State = state;
      }
      rows.push(fields);
    }

    if (primaryPhoneIndex < 0 && ownerPhoneIndexes.length === 0) {
      throw new Error('No phone-number column was recognized. Check the header row before importing.');
    }
    if (!rows.length) throw new Error('No leads with phone numbers were found. Check the pasted rows and their phone columns.');
    return {
      rows, totalRows: grid.length - 1, readyRows: rows.length, blankRows, skippedNoPhone, invalidPhoneCount,
      unmappedHeaders, recognizedHeaders: rawHeaders.filter((h, i) => h && known.has(kinds[i])),
      batchId: newBatchId(),
    };
  }

  window.ElvinLeadImport = { parsePastedLeads, normalizePhone };
})();
