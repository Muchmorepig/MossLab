"""Use the loopback OpenSSH setup of tree_browser.py, with synthetic entries only."""
from playwright.sync_api import expect


def check_context(page, root):
    # Seed temporary entries through the same API used by the personal space.
    ids = page.evaluate("""async () => {
        let snapshot = await PersonalContext.read();
        const ids = [];
        for(const [text, access] of [['Use unit ZZ-12', 'ask'], ['Local only ZZ-99', 'private']]){
            snapshot = await PersonalContext.change(snapshot, {type:'upsert',
                entry:{category:'preferences', text, projectId:currentProject().id, access, status:'active'}});
            ids.push(snapshot.data.entries.at(-1).id);
        }
        return ids;
    }""")
    guidance = root / 'AGENTS.md'
    original = b'# Existing guidance\r\n'
    assert not guidance.exists()
    guidance.write_bytes(original)
    guidance.chmod(0o600)
    page.locator('#shareContext').click()
    expect(page.locator('#csRemote')).to_have_text('未共享', timeout=30000)
    expect(page.locator('#csMemoryRows input')).to_have_count(1)
    expect(page.locator('#csMemoryRows input')).not_to_be_checked()
    expect(page.locator('#csList')).not_to_contain_text('ZZ-99')
    page.locator('#csMemoryRows input').check()
    page.locator('#csPreview').click()
    expect(page.locator('#csContent')).to_contain_text('Use unit ZZ-12')
    assert guidance.read_bytes() == original
    page.locator('#csPublish').click()
    expect(page.locator('#csStatus')).to_contain_text('已发布', timeout=30000)
    assert guidance.read_bytes().startswith(original) and b'ZZ-12' not in guidance.read_bytes()
    page.locator('#csClose').click()
    page.locator('#shareContext').click()
    expect(page.locator('#csRemote')).to_contain_text('已共享', timeout=30000)
    expect(page.locator('#csMemoryRows input')).not_to_be_checked()
    page.locator('#csRevoke').click()
    page.locator('#csConfirmRevoke').click()
    expect(page.locator('#csStatus')).to_contain_text('已撤回', timeout=30000)
    assert guidance.read_bytes() == original
    guidance.unlink()
    page.locator('#csClose').click()
    page.evaluate("""async ids => {
        let snapshot=await PersonalContext.read();
        for(const id of ids) snapshot=await PersonalContext.change(snapshot,{type:'remove',id});
    }""", ids)
    print('PASS browser selection, preview, SSH publish, refresh and revoke')
