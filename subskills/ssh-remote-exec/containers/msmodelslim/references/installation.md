# msmodelslim 安装与验证

## 安装位置

### 宿主机

```
/root/msmodelslim/
├── msmodelslim-26.0.0-py3-none-any.whl   (54.7MB)
├── install.sh
├── ms_install.py
└── README.md

${MSMODEL_WHEELHOUSE}/  # 定义在 varified_pipeline/.env，值为 ${DATA_ROOT}/msmodelslim_offline_wheelhouse
├── bracex-3.1-py3-none-any.whl
├── easydict-1.13-py3-none-any.whl
└── wcmatch-11.1-py3-none-any.whl
```

### 容器内

```
/usr/local/python3.12.13/lib/python3.12/site-packages/msmodelslim/
```

## 安装步骤

### 1. SSH 登录

```bash
ssh root@ -p 22
# 密码：
```

### 2. 进入容器

```bash
docker exec -it mindspeed-llm bash -l
```

### 3. 复制安装包

```bash
# 在宿主机执行
docker cp /root/msmodelslim/msmodelslim-26.0.0-py3-none-any.whl mindspeed-llm:/tmp/
docker cp ${MSMODEL_WHEELHOUSE}/*.whl mindspeed-llm:/tmp/  # ${MSMODEL_WHEELHOUSE} 定义在 varified_pipeline/.env
```

### 4. 安装

```bash
# 在容器内执行
pip install --no-deps /tmp/bracex-3.1-py3-none-any.whl \
               /tmp/easydict-1.13-py3-none-any.whl \
               /tmp/wcmatch-11.1-py3-none-any.whl

pip install --no-deps /tmp/msmodelslim-26.0.0-py3-none-any.whl
```

### 5. 清理

```bash
rm -f /tmp/*.whl
```

## 验证

### 基础验证

```bash
# pip 检查
pip show msmodelslim
pip list | grep modelslim

# Python 导入
python3 -c "import msmodelslim; print(msmodelslim.__file__)"
```

### 模块验证

```bash
# 查看子模块
python3 -c "import msmodelslim; import pkgutil; [print(m.name) for m in pkgutil.iter_modules(msmodelslim.__path__)]"

# 量化模块
python3 -c "from msmodelslim.quant import W8A8QuantConfig; print(W8A8QuantConfig)"
```

### 依赖验证

```bash
python3 << 'EOF'
deps = ['accelerate', 'easydict', 'einops', 'pydantic', 'requests', 'scipy', 'wcmatch']
for dep in deps:
    try:
        __import__(dep)
        print(f'✅ {dep}')
    except ImportError as e:
        print(f'❌ {dep}: {e}')
EOF
```

### 环境验证

```bash
# PyTorch
python3 -c "import torch; print(torch.__version__)"

# NPU
python3 -c "import torch; print(torch.npu.is_available())"

# CANN
echo $ASCEND_VERSION
```

## 打包为镜像

```bash
# Commit 容器为新镜像
docker commit -m "Add msmodelslim 26.0.0" \
              -a "WorkBuddy" \
              mindspeed-llm \
              mindspeed-llm:v26.1.0-cann9.1.0-modelslim26.0.0

# 验证新镜像
docker run --rm mindspeed-llm:v26.1.0-cann9.1.0-modelslim26.0.0 \
    python3 -c "import msmodelslim; print('OK')"
```

## 使用新镜像启动容器

```bash
docker run -d \
    --name mindspeed-llm-modelslim \
    --gpus all \
    -v /data:/data \
    -v /data/ckpt:/data/ckpt \
    mindspeed-llm:v26.1.0-cann9.1.0-modelslim26.0.0
```

## 故障排查

### 导入失败

```
ModuleNotFoundError: No module named 'msmodelslim'
```

**解决**：确认 pip install 成功，检查 PYTHONPATH。

### 依赖缺失

```
ImportError: libxxx.so: cannot open shared object file
```

**解决**：安装缺失的依赖包。

### NPU 不可用

```
torch.npu.is_available() → False
```

**解决**：检查 CANN 环境变量是否正确加载。

```bash
source /usr/local/Ascend/cann/tools/set_env.sh
```

## 镜像大小

| 镜像 | 大小 |
|------|------|
| 原始 mindspeed-llm | 15.9GB |
| + msmodelslim | 16.1GB |
| 增量 | ~200MB |
