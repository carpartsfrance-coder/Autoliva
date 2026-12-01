'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const dmRefaites = require('../../src/services/dmRefaites');
const claimFilter = require('../../src/services/claimFilter');
const seoIndexPolicy = require('../../src/services/seoIndexPolicy');

test('dm-refaites : la liste ne garde que des SKU DM-, sans commentaires ni casse', () => {
  const skus = dmRefaites.lire('# commentaire\n dm-51003 \nDM-79202 # pompe\nWC-4925\n\n');
  assert.deepEqual([...skus].sort(), ['DM-51003', 'DM-79202']);
});

test('dm-refaites : seule une copie DM- listée est refaite', () => {
  const skus = dmRefaites.lire('DM-51003');
  assert.equal(dmRefaites.estRefaite('dm-51003', skus), true);
  assert.equal(dmRefaites.estRefaite('DM-79202', skus), false);
  assert.equal(dmRefaites.estRefaite('WC-51003', new Set(['WC-51003'])), false);
});

test('dm-refaites : une copie DM- non listée reste dans la famille DM et sort par le préfixe', () => {
  assert.equal(claimFilter.familleDuSku('DM-99999999'), 'DM');
  const familles = new Set(['products']);
  assert.equal(seoIndexPolicy.produitNoindex({ _id: 'aaaaaaaaaaaaaaaaaaaaaaaa', sku: 'DM-99999999' }, familles), true);
});
