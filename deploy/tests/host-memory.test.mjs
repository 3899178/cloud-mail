import test from 'node:test';
import assert from 'node:assert/strict';
import { checkHostMemory } from '../ops.mjs';

const id = 'a'.repeat(64);
function probe(sample, target='preview', container=id) {
  return checkHostMemory(target, args => {
    if (args[0]==='ps') {
      assert.ok(args.includes('label=com.docker.compose.project=cloud-mail-'+target));
      assert.ok(args.includes('label=com.docker.compose.service=mail-sync'));
      return Buffer.from(container+'\n');
    }
    assert.deepEqual(args, ['exec',id,'cat','/sys/fs/cgroup/memory.max','/sys/fs/cgroup/memory.swap.max','/sys/fs/cgroup/memory.swap.current']);
    return Buffer.from(sample);
  });
}
test('rejects unlimited effective swap even when Compose requests none',()=>{
  assert.throws(()=>probe('335544320\nmax\n86650880\n'),/HOST_SWAP_LIMIT/);
  assert.throws(()=>probe('335544320\n0\n86650880\n'),/HOST_SWAP_IN_USE/);
});
test('requires an unambiguous running service and complete kernel measurements',()=>{
  for(const container of ['',id+'\n'+id,'invalid']) assert.throws(()=>probe('','preview',container),/HOST_CONTAINER/);
  for(const sample of ['335544320\n0\n','max\n0\n0\n','335544320\n1\n0\n','335544320\n0\n0\nextra']) {
    assert.throws(()=>probe(sample),/HOST_/);
  }
  assert.throws(()=>probe('','other'),/HOST_TARGET/);
  assert.deepEqual(probe('335544320\n0\n0\n','production'),{memoryMax:335544320,swapMax:0,swapCurrent:0});
})
