import { useViewOpened, useViewReturn } from '../shell/CachedView';
import React, { useState, useEffect } from 'react';
import { Table, Button, App } from 'antd';
import { CheckOutlined } from '@ant-design/icons';
import { ImageRec, pendingApi } from '../services/api';
import { Seg } from '../components/ui';

interface Props {
  onConfirmed: () => void;
}

const PendingView: React.FC<Props> = ({ onConfirmed }) => {
  const { message } = App.useApp();
  const [items, setItems] = useState<ImageRec[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedRowKeys, setSelectedRowKeys] = useState<React.Key[]>([]);
  const [selectedType, setSelectedType] = useState<'main' | 'detail'>('main');

  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [revision, setRevision] = useState(0);
  const [saving, setSaving] = useState(false);
  const pageSize = 50;
  useViewReturn(() => {
    setSelectedRowKeys([]);
    setRevision(value => value + 1);
  });

  const opened = useViewOpened();
  useEffect(() => {
    if (!opened) return;
    let active = true;
    setLoading(true);
    pendingApi.list(page, pageSize).then(data => {
      if (!active) return;
      setTotal(data.total);
      setItems(data.items);
      if (!data.items.length && page > 1) setPage(Math.max(1, Math.ceil(data.total / pageSize)));
    }).catch(() => {
      if (active) message.error('加载待确认图片失败');
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [opened, page, revision, message]);

  const submit = async (ignoredId?: number) => {
    if (saving) return;
    setSaving(true);
    try {
      if (ignoredId !== undefined) {
        await pendingApi.ignore(ignoredId);
        setSelectedRowKeys(keys => keys.filter(key => key !== ignoredId));
      } else {
        await pendingApi.confirm(selectedRowKeys.map(id => ({ id: Number(id), image_type: selectedType })));
        message.success(`已确认 ${selectedRowKeys.length} 条`);
        setSelectedRowKeys([]);
      }
      onConfirmed();
    } catch (err: any) {
      message.error(err?.response?.data?.error || '处理失败，请重试');
      if (err?.response?.status === 409) setSelectedRowKeys([]);
    } finally {
      setSaving(false);
      setRevision(r => r + 1);
    }
  };

  const columns = [
    { title: '条码', dataIndex: 'barcode', width: 140,
      render: (v: string) => <span className="mono">{v}</span> },
    { title: '序号', dataIndex: 'sequence', width: 60,
      render: (v: number) => <span className="mono">{v}</span> },
    { title: '文件名', dataIndex: 'filename', ellipsis: true },
    { title: '文件夹', dataIndex: 'folder_path', ellipsis: true,
      render: (v: string) => <span className="mono" style={{ fontSize: 11, color: 'var(--t2)' }}>{v}</span> },
    { title: '大小', dataIndex: 'file_size', width: 90,
      render: (s: number) => <span className="mono">{(s / 1024).toFixed(0)} KB</span> },
    { title: '操作', width: 70, render: (_: unknown, r: ImageRec) => (
      <Button size="small" type="link" disabled={saving} onClick={() => submit(r.id)}>忽略</Button>
    )},
  ];

  return (
    <>
      <div className="view-head">
        <div className="view-sub">扫描发现的新图片，确认类型后进入图库</div>
        <div className="view-head-right">
          <span className="hint">确认为</span>
          <Seg
            value={selectedType}
            onChange={setSelectedType}
            options={[
              { value: 'main', label: '主图' },
              { value: 'detail', label: '详情图' },
            ]}
          />
          <Button
            type="primary"
            icon={<CheckOutlined />}
            loading={saving} onClick={() => submit()}
            disabled={selectedRowKeys.length === 0}
          >
            确认选中 ({selectedRowKeys.length})
          </Button>
        </div>
      </div>

      <div className="panel">
        {loading && !items.length ? (
          <div className="panel-pad hint" role="status">正在加载待确认图片…</div>
        ) : <Table
          rowKey="id"
          columns={columns}
          dataSource={items}
          loading={loading || saving}
          size="small"
          rowSelection={{ preserveSelectedRowKeys: true, selectedRowKeys, onChange: keys => setSelectedRowKeys(keys) }}
          pagination={{ pageSize, current: page, total, onChange: setPage, showSizeChanger: false, showTotal: (t) => `共 ${t} 条` }}
        />}
      </div>
    </>
  );
};

export default React.memo(PendingView);
