#!/bin/bash
#SBATCH --job-name=download_seattle_panos
#SBATCH --account=<your_account>
#SBATCH --partition=gpu-l40s
#SBATCH --nodes=1
#SBATCH --ntasks-per-node=16
#SBATCH --mem=128G
#SBATCH --time=168:00:00
#SBATCH --requeue
#SBATCH --chdir=/path/to/artscape/pipeline
#SBATCH --output=/path/to/artscape/pipeline/cluster/outputs/download_panos.out # where STDOUT goes
#SBATCH --error=/path/to/artscape/pipeline/cluster/outputs/download_panos.err # where STDERR goes

# Build the container once, from cluster/:  apptainer build urbanart.sif urbanart.def
# Create the log directory before submitting:  mkdir -p cluster/outputs
# Modules to use (optional).
module load apptainer

# Your programs to run.
apptainer exec --bind /path/to:/path/to /path/to/artscape/pipeline/cluster/urbanart.sif bash /path/to/artscape/pipeline/cluster/download.sh &> /path/to/artscape/pipeline/cluster/outputs/full_out.txt

